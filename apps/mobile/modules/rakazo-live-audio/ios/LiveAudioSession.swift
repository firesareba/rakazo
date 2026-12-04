import AVFAudio

/**
 * One live voice call pipe: microphone audio up at 16 kHz mono PCM16, provider audio back
 * at 24 kHz, and barge-in flushing playback. The socket is the app's `/api/voice/live`.
 *
 * The audio session is not configured by default: during a CallKit call the system owns it,
 * and setting a category on top of CallKit's activation silently resets it. Callers pass
 * ownsAudioSession when testing outside a call.
 */
final class LiveAudioSession: NSObject {

  /// Everything the native layer can tell JS about the call.
  enum Frame {
    case ready
    case inputTranscript(String), outputTranscript(String)
    case turnComplete
    case interrupted
    case closing, closed(String?)
    case error(String)
  }

  var onFrame: ((Frame) -> Void)?

  private let url: URL
  private let headers: [String: String]
  private let ownsAudioSession: Bool

  private var session: URLSession?
  private var socket: URLSessionWebSocketTask?
  private var engine = AVAudioEngine()
  private var player = AVAudioPlayerNode()
  private var sendConverter: AVAudioConverter?
  private var recvConverter: AVAudioConverter?
  private var upCarry = Data()
  private var nextSampleTime: Int64?
  private var playing = false
  private var stopped = false

  private static let upSampleRate = 16_000.0
  private static let downSampleRate = 24_000.0
  /// Chunk the mic into 64 ms frames, matching the web pipe's cadence.
  private static let upChunkFrames = 1024

  init(url: URL, headers: [String: String], ownsAudioSession: Bool) {
    self.url = url
    self.headers = headers
    self.ownsAudioSession = ownsAudioSession
    super.init()
  }

  // MARK: Lifecycle

  func start() throws {
    if ownsAudioSession {
      try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
      try AVAudioSession.sharedInstance().setActive(true)
    }
    let upFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.upSampleRate, channels: 1, interleaved: true)!
    let downFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.downSampleRate, channels: 1, interleaved: true)!
    sendConverter = AVAudioConverter(from: engine.inputNode.format, to: upFormat)
    recvConverter = AVAudioConverter(from: downFormat, to: engine.mainMixerNode.format)
    engine.attach(player)

    let configuration = URLSessionConfiguration.default
    configuration.httpAdditionalHeaders = headers
    configuration.timeoutIntervalForRequest = 30
    let session = URLSession(configuration: configuration)
    self.session = session
    let socket = session.webSocketTask(with: url)
    self.socket = socket
    socket.resume()
    readLoop()

    playing = true
    configureCapture()
    engine.prepare()
    try engine.start()
  }

  func stop() {
    guard !stopped else { return }
    stopped = true
    playing = false
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    player.stop()
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    engine.detach(player)
    nextSampleTime = nil
    if ownsAudioSession {
      try? AVAudioSession.sharedInstance().setActive(false)
    }
    onFrame?(.closed(nil))
    onFrame = nil
  }

  // MARK: Capture up

  private func configureCapture() {
    engine.inputNode.installTap(onBus: 0, bufferSize: 2048, format: engine.inputNode.format) { [weak self] buffer, _ in
      guard let self, self.playing, let converted = self.toUpBytes(buffer) else { return }
      self.upCarry.append(converted)
      while self.upCarry.count >= Self.upChunkFrames * 2 {
        let chunk = self.upCarry.prefix(Self.upChunkFrames * 2)
        self.upCarry.removeFirst(Self.upChunkFrames * 2)
        self.socket?.send(Data(chunk)) { _ in }
      }
    }
  }

  /// Any hardware capture format to 16 kHz mono PCM16 bytes.
  private func toUpBytes(_ buffer: AVAudioPCMBuffer) -> Data? {
    guard let converter = sendConverter else { return nil }
    let ratio = converter.outputFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 1)
    guard let out = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else { return nil }
    guard convert(buffer, into: out, using: converter) else { return nil }
    return bytes(of: out)
  }

  // MARK: Playback down

  private func onAudioChunk(_ data: Data) {
    guard playing else { return }
    let downFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.downSampleRate, channels: 1, interleaved: true)!
    let frameCount = AVAudioFrameCount(data.count / 2)
    guard frameCount > 0, let recvConverter else { return }
    guard let source = AVAudioPCMBuffer(pcmFormat: downFormat, frameCapacity: frameCount) else { return }
    source.frameLength = frameCount
    guard let bytes = source.int16ChannelData?[0] else { return }
    memcpy(bytes, (data as NSData).bytes, data.count)

    let outFormat = engine.mainMixerNode.format
    guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: frameCount) else { return }
    guard convert(source, into: out, using: recvConverter), out.frameLength > 0 else { return }

    // Schedule by sample time so chunks play gapless; a late chunk clamps to now.
    let rate = outFormat.sampleRate
    let sampleTime = nextSampleTime ?? {
      let now = player.lastRenderTime.flatMap { player.playerTime(forNodeTime: $0).flatMap { player.sampleTime(forPlayerTime: $0) } } ?? 0
      return Int64(now)
    }()
    let lead = Int64(0.02 * rate)
    let live = player.sampleTime(forPlayerTime: player.playerTime(forNodeTime: player.lastRenderTime ?? AVAudioTime.now())!) ?? Int64(sampleTime)
    let start = max(sampleTime, live + lead)
    let when = AVAudioTime(sampleTime: start, atRate: rate)
    player.scheduleBuffer(out, at: when, completionHandler: nil)
    nextSampleTime = start + Int64(out.frameLength)
    player.play()
  }

  private func flush() {
    player.stop()
    nextSampleTime = nil
  }

  // MARK: Socket

  private func readLoop() {
    socket?.receive { [weak self] message in
      guard let self else { return }
      switch message {
      case .failure:
        self.onFrame?(.error("The voice connection failed."))
        self.stop()
      case .success(.data(let data)):
        self.onAudioChunk(data)
        self.readLoop()
      case .success(.string(let text)):
        self.handle(text)
        self.readLoop()
      @unknown default:
        self.readLoop()
      }
    }
  }

  private func handle(_ text: String) {
    guard
      let data = text.data(using: .utf8),
      let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    switch frame["type"] as? String {
    case "ready": onFrame?(.ready)
    case "inputTranscript": onFrame?(.inputTranscript(frame["text"] as? String ?? ""))
    case "outputTranscript": onFrame?(.outputTranscript(frame["text"] as? String ?? ""))
    case "turnComplete": onFrame?(.turnComplete)
    case "interrupted": flush(); onFrame?(.interrupted)
    case "closing": onFrame?(.closing)
    case "closed": stop()
    case "error": onFrame?(.error(frame["message"] as? String ?? ""))
    default: break
    }
  }

  // MARK: Audio conversion helpers

  private func convert(
    _ source: AVAudioPCMBuffer, into destination: AVAudioPCMBuffer, using converter: AVAudioConverter
  ) -> Bool {
    var filled = false
    var error: NSError?
    converter.convert(to: destination, from: source) { _, status in
      if filled { status.pointee = .endData }
      filled = true
      return .none
    }
    if let error, error.code != 0 { return false }
    return destination.frameLength > 0 || source.frameLength == 0
  }

  private func bytes(of buffer: AVAudioPCMBuffer) -> Data {
    guard let channel = buffer.int16ChannelData?[0] else { return Data() }
    return Data(bytes: channel, count: Int(buffer.frameLength) * 2)
  }
}