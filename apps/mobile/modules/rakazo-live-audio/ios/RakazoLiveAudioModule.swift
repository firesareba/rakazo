import ExpoModulesCore
import AVFAudio

/// The live voice pipe for one call. `start` opens the socket and streams until `stop`.
public class RakazoLiveAudioModule: Module {
  private var session: LiveAudioSession?

  public func definition() -> ModuleDefinition {
    Name("RakazoLiveAudio")

    Events("onFrame", "onClosed")

    /// Joins the call's live session: url is wss(s)://…/api/voice/live?callId=…,
    /// headers carry the app's server auth. When ownsAudioSession is false the caller is
    /// inside a CallKit call and the system session stays untouched.
    ///
    /// Async on purpose: configuring the audio session and starting the engine are
    /// CoreAudio calls that can block, and a synchronous bridge call that blocks takes the
    /// process down with the audio server rather than throwing.
    AsyncFunction("start") { (url: String, headers: [String: String], ownsAudioSession: Bool, promise: Promise) in
      guard self.session == nil else {
        promise.resolve("already-starting")
        return
      }
      guard let parsed = URL(string: url) else {
        self.emit(event: "onFrame", payload: ["kind": "error", "message": "The live voice address is invalid."])
        promise.resolve("invalid")
        return
      }
      let session = LiveAudioSession(url: parsed, headers: headers, ownsAudioSession: ownsAudioSession)
      session.onFrame = { [weak self, weak session] frame in
        switch frame {
        case .ready: self?.emit(event: "onFrame", payload: ["kind": "ready"])
        case .inputTranscript(let text): self?.emit(event: "onFrame", payload: ["kind": "inputTranscript", "text": text])
        case .outputTranscript(let text): self?.emit(event: "onFrame", payload: ["kind": "outputTranscript", "text": text])
        case .turnComplete: self?.emit(event: "onFrame", payload: ["kind": "turnComplete"])
        case .interrupted: self?.emit(event: "onFrame", payload: ["kind": "interrupted"])
        case .closing: self?.emit(event: "onFrame", payload: ["kind": "closing"])
        case .closed(let reason): self?.emit(event: "onClosed", payload: ["reason": reason ?? ""])
        case .error(let message): self?.emit(event: "onFrame", payload: ["kind": "error", "message": message])
        }
      }
      do {
        try session.start()
        self.session = session
        promise.resolve("ok")
      } catch {
        session.onFrame = nil
        // What went wrong is the one thing the caller can act on: a call with no microphone
        // says so, rather than the same refusal for every failure.
        let message = (error as? LiveAudioError)?.message ?? "The live voice session could not start."
        self.emit(event: "onFrame", payload: ["kind": "error", "message": message])
        promise.resolve("error")
      }
    }

    Function("stop") {
      self.session?.stop()
      self.session = nil
    }
  }
}