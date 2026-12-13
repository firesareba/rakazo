import AVFAudio
import Foundation

/**
 * One live voice call pipe: microphone audio up at 16 kHz mono PCM16, provider audio back
 * at 24 kHz, and barge-in flushing playback. The socket is the app's `/api/voice/live`.
 *
 * The audio session is not configured by default: during a CallKit call the system owns it,
 * and setting a category on top of CallKit's activation silently resets it. Callers pass
 * ownsAudioSession when testing outside a call.
 */
/// Why a call's audio could not start, as the caller is told it. */
enum LiveAudioError: Error {
  case microphoneUnavailable
  case cancelled

  var message: String {
    switch self {
    case .microphoneUnavailable:
      return "The microphone is not available on this device."
    case .cancelled:
      return "The live voice session was cancelled."
    }
  }
}

/**
 * Signals when the session holding it is fully gone. Declared before the engine property so
 * it is released after the engine during teardown: the module waits on it before starting a
 * replacement engine, because starting one while the old engine is still deallocating aborts
 * inside AudioToolbox in the simulator (AURemoteIO RPC timeout).
 */
final class RetirementToken {
  let semaphore = DispatchSemaphore(value: 0)
  deinit { semaphore.signal() }
}

final class LiveAudioSession: NSObject {

  /// Everything the native layer can tell JS about the call.
  enum Frame {
    case ready(botId: String)
    case inputTranscript(String, botId: String), outputTranscript(String, botId: String)
    case turnComplete(botId: String)
    case interrupted(botId: String)
    case closing, closed(String?)
    case error(String)
  }

  var onFrame: ((Frame) -> Void)?

  let url: URL
  private let headers: [String: String]
  private let ownsAudioSession: Bool
  /// The bots on this call, in call order; each gets its own player node.
  private let botIds: [String]

  let retirementToken = RetirementToken()
  private var session: URLSession?
  private var socket: URLSessionWebSocketTask?
  private var engine = AVAudioEngine()
  /// One player per participant, keyed by bot id; "" is the single unnamed pipe.
  private var players: [String: AVAudioPlayerNode] = [:]
  /// The microphone's hardware format, which voice processing dictates.
  private var inputFormat: AVAudioFormat?
  /// Converts that format to the pipe's, off the render thread.
  private var upConverter: AVAudioConverter?
  /// Serial, so one conversion runs at a time and the converter is never used twice over.
  private let upQueue = DispatchQueue(label: "rakazo.live-audio.capture")
  private var upCarry = Data()
  private var nextSampleTimes: [String: Int64] = [:]
  private var playing = false
  private let stateLock = NSLock()
  private var stoppedFlag = false
  /// Read from the render tap, the socket queue and the module queue alike.
  private(set) var stopped: Bool {
    get {
      stateLock.lock()
      defer { stateLock.unlock() }
      return stoppedFlag
    }
    set {
      stateLock.lock()
      stoppedFlag = newValue
      stateLock.unlock()
    }
  }

  /// Serializes teardown: a stop racing the socket-failure path waits for the first teardown
  /// to finish instead of tearing the same engine down twice underneath it.
  private let teardownLock = NSLock()
  private var loggedConversionFailure = false
  private var loggedFirstBuffer = false
  private var loggedAudibleBuffer = false
  private var loggedFirstSend = false

  private static let upSampleRate = 16_000.0
  private static let downSampleRate = 24_000.0
  /// Chunk the mic into 64 ms frames, matching the web pipe's cadence.
  private static let upChunkFrames = 1024

  init(url: URL, headers: [String: String], ownsAudioSession: Bool, botIds: [String] = []) {
    self.url = url
    self.headers = headers
    self.ownsAudioSession = ownsAudioSession
    self.botIds = botIds
    super.init()
  }

  // MARK: Lifecycle

  func start() throws {
    try requireRunning()
    if ownsAudioSession {
      // The chat mode is what turns on Apple's echo cancellation, gain control and noise
      // suppression; without it a call on speaker hears itself.
      try AVAudioSession.sharedInstance().setCategory(
        .playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth]
      )
      try AVAudioSession.sharedInstance().setActive(true)
    }
    let downFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Self.downSampleRate, channels: 1, interleaved: true
    )!
    let upFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Self.upSampleRate, channels: 1, interleaved: true
    )!
    // The playback graph goes in before voice processing is enabled, so the voice-processing
    // unit sees the output bus as the echo it has to cancel. One player per participant:
    // they mix into the main mixer for free, and stopping one cannot stop another. The
    // connection names the pipe's format: with none named, the player node has no format
    // of its own yet and the engine asserts instead of negotiating.
    NSLog("[LiveAudio] connecting %d player(s)", botIds.isEmpty ? 1 : botIds.count)
    let graph = try buildGraph(downFormat: downFormat)
    engine = graph.engine
    players = graph.players
    try requireRunning()
    // No voice-processing unit on the input node: enabling it asserts inside the audio
    // graph when the route is mid-transition (at 0 Hz, and once observed even at a
    // reported 48 kHz), taking the whole process down with no catchable error. The
    // session's voice-chat mode already asks the system for echo cancellation, gain and
    // noise suppression, so the call runs processed without the unit.
    let preFormat = graph.inputFormat
    NSLog(
      "[LiveAudio] input format %@, isInputAvailable %d",
      preFormat.debugDescription,
      AVAudioSession.sharedInstance().isInputAvailable ? 1 : 0
    )
    // The capture format is the hardware's, and the input node's tap must take it as it
    // is: asking for any other is refused outright.
    NSLog("[LiveAudio] reading capture format")
    var capturedFormat = waitForInputFormat(engine)
    try requireRunning()
    // A machine with no usable input hands back an empty format. Building a buffer or a
    // converter from it aborts the process, so the call fails here instead, where it can
    // be reported.
    if !isValidFormat(capturedFormat) {
      throw LiveAudioError.microphoneUnavailable
    }
    inputFormat = capturedFormat
    upConverter = AVAudioConverter(from: capturedFormat, to: upFormat)
    NSLog(
      "[LiveAudio] capture format %@, converter %d",
      capturedFormat.debugDescription,
      upConverter == nil ? 0 : 1
    )

    try requireRunning()
    let configuration = URLSessionConfiguration.default
    configuration.httpAdditionalHeaders = headers
    configuration.timeoutIntervalForRequest = 30
    let session = URLSession(configuration: configuration)
    self.session = session
    let socket = session.webSocketTask(with: url)
    self.socket = socket
    NSLog("[LiveAudio] connecting socket %@%@", url.host ?? "?", url.path)
    socket.resume()
    readLoop()

    playing = true
    // The first start can still refuse (its IO unit is not settled even on an engine that
    // ran a negotiation cycle), so a failed start rebuilds the graph on the same socket
    // and tries again, a few times, before the call is given up as unstartable.
    var startError: Error?
    for attempt in 0..<4 {
      try requireRunning()
      guard isValidFormat(capturedFormat) else {
        startError = LiveAudioError.microphoneUnavailable
        break
      }
      configureCapture(inputFormat: capturedFormat)
      engine.prepare()
      do {
        try engine.start()
        NSLog("[LiveAudio] engine running")
        startError = nil
        break
      } catch {
        NSLog(
          "[LiveAudio] engine start attempt %d failed: %@",
          attempt,
          String(describing: error)
        )
        startError = error
        engine.stop()
        if attempt == 3 { break }
        try requireRunning()
        Thread.sleep(forTimeInterval: 0.5)
        do {
          let rebuilt = try buildGraph(downFormat: downFormat)
          engine = rebuilt.engine
          players = rebuilt.players
          capturedFormat = waitForInputFormat(engine)
          try requireRunning()
          guard isValidFormat(capturedFormat) else {
            startError = LiveAudioError.microphoneUnavailable
            break
          }
          inputFormat = capturedFormat
          upConverter = AVAudioConverter(from: capturedFormat, to: upFormat)
        } catch {
          startError = error
          break
        }
      }
    }
    try requireRunning()
    if let startError { throw startError }
  }

  private func requireRunning() throws {
    if stopped { throw LiveAudioError.cancelled }
  }

  /**
   * The input node's format, once the session has settled enough to report one. It reads
   * as 0 Hz until the audio route exists, which varies from call to call, so the first
   * reading is not evidence about the hardware.
   */
  private func isValidFormat(_ format: AVAudioFormat) -> Bool {
    format.sampleRate.isFinite && format.sampleRate > 0 && format.channelCount >= 1
  }

  private func waitForInputFormat(_ candidate: AVAudioEngine, polls: Int = 150) -> AVAudioFormat {
    var format = candidate.inputNode.outputFormat(forBus: 0)
    for _ in 0..<polls {
      if stopped || isValidFormat(format) {
        return format
      }
      Thread.sleep(forTimeInterval: 0.02)
      format = candidate.inputNode.outputFormat(forBus: 0)
    }
    return format
  }

  /**
   * The playback graph, with an input format negotiated on an engine that has proven it
   * can run. The node can report 0 Hz until the audio route exists, and an engine
   * created before it does keeps reporting 0 Hz even once the route is up, so attempts
   * build a fresh engine each time over a few seconds, briefly running each one. A
   * readable format alone is not enough: an engine accepted within a fraction of a
   * second of activation can still fail to start its IO unit, so only an engine that
   * completed a start/stop cycle is handed back. Routing the input node into the graph
   * instead cannot initialise the output chain at 0 Hz.
   */
  private func buildGraph(downFormat: AVAudioFormat) throws -> (
    engine: AVAudioEngine, players: [String: AVAudioPlayerNode], inputFormat: AVAudioFormat
  ) {
    let session = AVAudioSession.sharedInstance()
    for attempt in 0..<20 {
      try requireRunning()
      let candidate = AVAudioEngine()
      var candidatePlayers: [String: AVAudioPlayerNode] = [:]
      for botId in (botIds.isEmpty ? [""] : botIds) {
        let player = AVAudioPlayerNode()
        candidate.attach(player)
        candidate.connect(player, to: candidate.mainMixerNode, format: downFormat)
        candidatePlayers[botId] = player
      }
      // Keep the candidate reachable from stop() while it is being negotiated.
      engine = candidate
      players = candidatePlayers
      let inputs = session.currentRoute.inputs.map { $0.portName }.joined(separator: ",")
      var format = candidate.inputNode.outputFormat(forBus: 0)
      do {
        candidate.prepare()
        try candidate.start()
        let polled = waitForInputFormat(candidate, polls: 15)
        candidate.stop()
        try requireRunning()
        if isValidFormat(polled) {
          format = polled
        } else {
          let after = candidate.inputNode.outputFormat(forBus: 0)
          if isValidFormat(after) { format = after }
        }
        NSLog(
          "[LiveAudio] input format attempt %d: %@, route inputs [%@]",
          attempt,
          format.debugDescription,
          inputs
        )
        if isValidFormat(format) {
          return (candidate, candidatePlayers, format)
        }
      } catch {
        candidate.stop()
        NSLog(
          "[LiveAudio] input negotiation attempt %d failed: %@",
          attempt,
          String(describing: error)
        )
      }
      try requireRunning()
      Thread.sleep(forTimeInterval: 0.3)
    }
    throw LiveAudioError.microphoneUnavailable
  }

  func stop() {
    guard teardown() else { return }
    onFrame?(.closed(nil))
    onFrame = nil
  }

  /// Stops the engine and socket exactly once, on whichever queue gets here first. The
  /// socket-failure path runs this before telling JS, so a retry triggered by that message
  /// can never start a replacement engine against a graph that has not been torn down yet.
  private func teardown() -> Bool {
    teardownLock.lock()
    defer { teardownLock.unlock() }
    guard !stopped else { return false }
    stopped = true
    playing = false
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    session?.invalidateAndCancel()
    session = nil
    for player in players.values { player.stop() }
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    for player in players.values { engine.detach(player) }
    players.removeAll()
    nextSampleTimes.removeAll()
    upCarry.removeAll()
    upConverter = nil
    inputFormat = nil
    if ownsAudioSession {
      try? AVAudioSession.sharedInstance().setActive(false)
    }
    return true
  }

  // MARK: Capture up

  /**
   * Taps the microphone in the hardware's own format. Only a copy of the samples happens
   * on the render thread: conversion and the socket live on the capture queue, and a
   * converter that runs on this thread aborts the process rather than throwing.
   */
  private func configureCapture(inputFormat: AVAudioFormat) {
    engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) {
      [weak self] buffer, _ in
      guard let self, self.playing, !self.stopped else { return }
      let channels = self.channelData(of: buffer)
      // The engine reuses this buffer as soon as the tap returns, so its length is read
      // now and carried with the copy; reading it on the capture queue would size the
      // conversion for some other buffer's contents.
      let frameLength = buffer.frameLength
      self.upQueue.async {
        self.sendUp(channels, frameLength: frameLength)
      }
    }
  }

  /**
   * The tap's samples as one block per channel, packed. The stride is measured in
   * samples, not bytes: a contiguous channel is frameLength * sampleSize bytes, and a
   * channel sharing one interleaved chunk is gathered sample by sample.
   */
  private func channelData(of buffer: AVAudioPCMBuffer) -> [Data] {
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return [] }
    switch buffer.format.commonFormat {
    case .pcmFormatFloat32:
      guard let channels = buffer.floatChannelData else { return [] }
      return channelBlocks(
        channels: (0..<Int(buffer.format.channelCount)).map { UnsafeRawPointer(channels[$0]) },
        stride: buffer.stride,
        sampleSize: MemoryLayout<Float32>.size,
        frames: frames
      )
    case .pcmFormatInt16:
      guard let channels = buffer.int16ChannelData else { return [] }
      return channelBlocks(
        channels: (0..<Int(buffer.format.channelCount)).map { UnsafeRawPointer(channels[$0]) },
        stride: buffer.stride,
        sampleSize: MemoryLayout<Int16>.size,
        frames: frames
      )
    default:
      return []
    }
  }

  private func channelBlocks(
    channels: [UnsafeRawPointer], stride: Int, sampleSize: Int, frames: Int
  ) -> [Data] {
    channels.map { base in
      if stride == 1 {
        return Data(bytes: base, count: frames * sampleSize)
      }
      var block = Data(count: frames * sampleSize)
      block.withUnsafeMutableBytes { destination in
        guard let destinationBase = destination.baseAddress else { return }
        for frame in 0..<frames {
          memcpy(
            destinationBase.advanced(by: frame * sampleSize),
            base.advanced(by: frame * stride * sampleSize),
            sampleSize
          )
        }
      }
      return block
    }
  }

  private func sendUp(_ channels: [Data], frameLength: AVAudioFrameCount) {
    guard playing, !stopped, let converter = upConverter, let inputFormat else { return }
    let source = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: frameLength)
    let scaled = frameLength * AVAudioFrameCount(converter.outputFormat.sampleRate / inputFormat.sampleRate)
    guard
      let source,
      let destination = AVAudioPCMBuffer(
        // The converter requires room for the input's length as well as what it produces,
        // with headroom for the frames it holds back between calls.
        pcmFormat: converter.outputFormat,
        frameCapacity: max(frameLength, scaled) + 1024
      )
    else { return }
    fill(source, with: channels, frameLength: frameLength)
    // The simple convert(to:from:) refuses sample-rate conversion outright (-50), so the
    // input-block form is used: this chunk once, then no data now, because the tap keeps
    // supplying the stream chunk by chunk and the converter holds frames between calls.
    var supplied = false
    var conversionError: NSError?
    let status = converter.convert(to: destination, error: &conversionError) { _, outStatus in
      if supplied {
        outStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      outStatus.pointee = .haveData
      return source
    }
    guard status != .error, conversionError == nil else {
      // A buffer that cannot be converted is dropped: the call keeps streaming what can.
      if !loggedConversionFailure {
        loggedConversionFailure = true
        NSLog(
          "[LiveAudio] microphone conversion failed: status %ld, error %@, input %@, output %@, source frames %u, destination capacity %u",
          Int64(status.rawValue),
          String(describing: conversionError),
          inputFormat.debugDescription,
          converter.outputFormat.debugDescription,
          source.frameLength,
          destination.frameCapacity
        )
      }
      return
    }
    if !loggedFirstBuffer || !loggedAudibleBuffer {
      let peak = peakLevel(of: channels, format: inputFormat)
      if !loggedFirstBuffer {
        loggedFirstBuffer = true
        NSLog(
          "[LiveAudio] capture flowing: peak %.4f, source frames %u, converted frames %u",
          peak,
          frameLength,
          destination.frameLength
        )
      }
      if !loggedAudibleBuffer, peak > 0.01 {
        loggedAudibleBuffer = true
        NSLog("[LiveAudio] capture audible: peak %.4f", peak)
      }
    }
    upCarry.append(pcm16Bytes(of: destination))
    while upCarry.count >= Self.upChunkFrames * 2 {
      let chunk = upCarry.prefix(Self.upChunkFrames * 2)
      upCarry.removeFirst(Self.upChunkFrames * 2)
      socket?.send(.data(Data(chunk))) { _ in }
      if !loggedFirstSend {
        loggedFirstSend = true
        NSLog("[LiveAudio] microphone audio sending")
      }
    }
  }

  private func peakLevel(of channels: [Data], format: AVAudioFormat) -> Double {
    guard let first = channels.first else { return 0 }
    switch format.commonFormat {
    case .pcmFormatFloat32:
      return first.withUnsafeBytes { raw -> Double in
        Double(raw.bindMemory(to: Float32.self).reduce(Float32(0)) { max($0, abs($1)) })
      }
    case .pcmFormatInt16:
      return first.withUnsafeBytes { raw -> Double in
        Double(raw.bindMemory(to: Int16.self).reduce(Int16(0)) { max($0, abs($1)) }) / 32_768
      }
    default:
      return 0
    }
  }

  private func fill(_ buffer: AVAudioPCMBuffer, with channels: [Data], frameLength: AVAudioFrameCount) {
    let pointers: [UnsafeMutableRawPointer]
    let sampleSize: Int
    if buffer.format.commonFormat == .pcmFormatFloat32, let floatChannels = buffer.floatChannelData {
      pointers = (0..<Int(buffer.format.channelCount)).map { UnsafeMutableRawPointer(floatChannels[$0]) }
      sampleSize = MemoryLayout<Float32>.size
    } else if let int16Channels = buffer.int16ChannelData {
      pointers = (0..<Int(buffer.format.channelCount)).map { UnsafeMutableRawPointer(int16Channels[$0]) }
      sampleSize = MemoryLayout<Int16>.size
    } else {
      return
    }
    for (index, block) in channels.enumerated() where index < pointers.count {
      copy(block, to: pointers[index], stride: buffer.stride, sampleSize: sampleSize)
    }
    buffer.frameLength = frameLength
  }

  private func copy(_ block: Data, to channel: UnsafeMutableRawPointer, stride: Int, sampleSize: Int) {
    if stride == 1 {
      block.withUnsafeBytes { _ = memcpy(channel, $0.baseAddress, $0.count) }
      return
    }
    block.withUnsafeBytes { source in
      guard let sourceBase = source.baseAddress else { return }
      for frame in 0..<(block.count / sampleSize) {
        memcpy(
          channel.advanced(by: frame * stride * sampleSize),
          sourceBase.advanced(by: frame * sampleSize),
          sampleSize
        )
      }
    }
  }

  private func pcm16Bytes(of buffer: AVAudioPCMBuffer) -> Data {
    guard let channel = buffer.int16ChannelData?[0] else { return Data() }
    return channelBlocks(
      channels: [UnsafeRawPointer(channel)],
      stride: buffer.stride,
      sampleSize: MemoryLayout<Int16>.size,
      frames: Int(buffer.frameLength)
    ).first ?? Data()
  }

  // MARK: Playback down

  /// The player for one participant, or the only player when the pipe is untagged.
  private func playerNode(for botId: String) -> AVAudioPlayerNode? {
    if let player = players[botId] { return player }
    return players.count == 1 ? players.values.first : nil
  }

  private func onAudioChunk(_ data: Data, botId: String = "") {
    guard playing, let player = playerNode(for: botId) else { return }
    let downFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Self.downSampleRate, channels: 1, interleaved: true
    )!
    let frameCount = AVAudioFrameCount(data.count / 2)
    guard frameCount > 0 else { return }
    guard let chunk = AVAudioPCMBuffer(pcmFormat: downFormat, frameCapacity: frameCount) else { return }
    chunk.frameLength = frameCount
    guard let bytesIn = chunk.int16ChannelData?[0] else { return }
    memcpy(bytesIn, (data as NSData).bytes, data.count)

    // The player node is connected at the pipe's rate, so the engine converts to the output
    // hardware itself: nothing here resamples.
    let key = botId.isEmpty ? "" : botId
    // The bot now arriving owns the floor: duck every other participant's queued audio.
    if players.count > 1 {
      for (id, node) in players { node.volume = id === key ? 1 : 0.25 }
    }
    let rate = downFormat.sampleRate
    let now = player.lastRenderTime
      .flatMap { player.playerTime(forNodeTime: $0).flatMap { $0.sampleTime } }
      ?? nextSampleTimes[key]
      ?? 0
    let lead = Int64(0.02 * rate)
    let start = max(nextSampleTimes[key] ?? now, now + lead)
    let when = AVAudioTime(sampleTime: start, atRate: rate)
    player.scheduleBuffer(chunk, at: when, completionHandler: nil)
    nextSampleTimes[key] = start + Int64(chunk.frameLength)
    player.play()
  }

  private func flush(botId: String = "") {
    guard let player = playerNode(for: botId) else { return }
    player.stop()
    nextSampleTimes[botId] = nil
  }

  // MARK: Socket

  private func readLoop() {
    socket?.receive { [weak self] message in
      guard let self else { return }
      switch message {
      case .failure(let error):
        let wasActive = !self.stopped
        if wasActive {
          NSLog("[LiveAudio] socket failed: %@", String(describing: error))
        }
        // Tear down before JS hears about it: the JS side retries by starting a replacement
        // session, and that start must never overlap this engine's teardown or deallocation.
        self.teardown()
        if wasActive {
          self.onFrame?(.error("The voice connection failed."))
          self.onFrame = nil
        }
      case .success(.data(let data)):
        guard !self.stopped else { return }
        self.onAudioChunk(data)
        self.readLoop()
      case .success(.string(let text)):
        guard !self.stopped else { return }
        self.handle(text)
        self.readLoop()
      @unknown default:
        guard !self.stopped else { return }
        self.readLoop()
      }
    }
  }

  private func handle(_ text: String) {
    guard
      let data = text.data(using: .utf8),
      let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    let botId = frame["botId"] as? String ?? ""
    switch frame["type"] as? String {
    case "ready": onFrame?(.ready(botId: botId))
    case "audio":
      // A group call's audio arrives tagged and encoded; a lone call's arrives binary.
      if let encoded = frame["data"] as? String, let data = Data(base64Encoded: encoded) {
        onAudioChunk(data, botId: botId)
      }
    case "inputTranscript": onFrame?(.inputTranscript(frame["text"] as? String ?? "", botId: botId))
    case "outputTranscript": onFrame?(.outputTranscript(frame["text"] as? String ?? "", botId: botId))
    case "turnComplete": onFrame?(.turnComplete(botId: botId))
    case "interrupted": flush(botId: botId); onFrame?(.interrupted(botId: botId))
    case "closing": onFrame?(.closing)
    case "closed": stop()
    case "error": onFrame?(.error(frame["message"] as? String ?? ""))
    default: break
    }
  }
}

