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
    AsyncFunction("start") { (url: String, headers: [String: String], ownsAudioSession: Bool, botIds: [String], promise: Promise) in
      guard let parsed = URL(string: url) else {
        self.emit(event: "onFrame", payload: ["kind": "error", "message": "The live voice address is invalid."])
        promise.resolve("invalid")
        return
      }
      // A new call supersedes the previous one, including while its startup is still negotiating.
      self.session?.stop()
      self.session = nil
      let session = LiveAudioSession(
        url: parsed, headers: headers, ownsAudioSession: ownsAudioSession, botIds: botIds
      )
      session.onFrame = { [weak self, weak session] frame in
        switch frame {
        case .ready(let botId): self?.emit(event: "onFrame", payload: ["kind": "ready", "botId": botId])
        case .inputTranscript(let text, let botId):
          self?.emit(event: "onFrame", payload: ["kind": "inputTranscript", "text": text, "botId": botId])
        case .outputTranscript(let text, let botId):
          self?.emit(event: "onFrame", payload: ["kind": "outputTranscript", "text": text, "botId": botId])
        case .turnComplete(let botId):
          self?.emit(event: "onFrame", payload: ["kind": "turnComplete", "botId": botId])
        case .interrupted(let botId):
          self?.emit(event: "onFrame", payload: ["kind": "interrupted", "botId": botId])
        case .closing: self?.emit(event: "onFrame", payload: ["kind": "closing"])
        case .closed(let reason): self?.emit(event: "onClosed", payload: ["reason": reason ?? ""])
        case .error(let message): self?.emit(event: "onFrame", payload: ["kind": "error", "message": message])
        }
      }
      // Publish before starting so stop() also works during negotiation.
      self.session = session
      do {
        try session.start()
        if session.stopped {
          if self.session === session { self.session = nil }
          promise.resolve("cancelled")
          return
        }
        promise.resolve("ok")
      } catch {
        session.stop()
        session.onFrame = nil
        if self.session === session { self.session = nil }
        if case LiveAudioError.cancelled = error {
          promise.resolve("cancelled")
          return
        }
        // What went wrong is the one thing the caller can act on: a call with no microphone
        // says so, rather than the same refusal for every failure.
        let message =
          (error as? LiveAudioError)?.message
          ?? "The live voice session could not start: \(error.localizedDescription)"
        self.emit(event: "onFrame", payload: ["kind": "error", "message": message])
        promise.resolve("error")
      }
    }

    Function("stop") { (url: String?) in
      if let url, self.session?.url.absoluteString != url { return }
      let session = self.session
      self.session = nil
      session?.stop()
    }
  }
}