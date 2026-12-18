import Foundation
import UIKit
import Nux

/// Thin React Native adapter over `Nux.NuxStandaloneBridgeCore`, shared by
/// `NuxieBridge` (TurboModule RPCs) and `NuxViewComponentView` (Fabric inline `<NuxView>`).
@objc(NuxStandaloneBridge)
public final class NuxStandaloneBridge: NSObject, @unchecked Sendable {
  @objc public static let shared = NuxStandaloneBridge()

  private final class EmitterBox: @unchecked Sendable {
    let emit: (String) -> Void
    init(_ emit: @escaping (String) -> Void) { self.emit = emit }
  }

  private let core = NuxStandaloneBridgeCore(
    options: NuxStandaloneBridgeOptions(
      bridgeLabel: "React Native",
      emitIntrinsicSizeEvents: true
    )
  )
  private let lock = NSLock()
  private var emitters: [UUID: EmitterBox] = [:]

  private override init() {
    super.init()
  }

  public func registerEmitter(_ emitter: @escaping (String) -> Void) -> UUID {
    let box = EmitterBox(emitter)
    let token = core.registerEmitter { event in
      guard let json = try? event.envelopeJSONString() else { return false }
      Task { @MainActor in
        box.emit(json)
      }
      return true
    }
    lock.withLock { emitters[token] = box }
    return token
  }

  public func unregisterEmitter(_ token: UUID) {
    _ = lock.withLock { emitters.removeValue(forKey: token) }
    core.unregisterEmitter(token)
  }

  public func preload(sourceJson: String) async throws {
    try await core.preload(sourceJson: sourceJson)
  }

  @MainActor
  public func present(startPayloadJson: String, emitterToken: UUID? = nil) throws {
    try core.present(startPayloadJson: startPayloadJson, emitterToken: emitterToken)
  }

  @MainActor
  public func registerInlineSession(sessionId: String, emitterToken: UUID?) {
    core.registerInlineSession(sessionId: sessionId, emitterToken: emitterToken)
  }

  @MainActor
  @objc public func mountInlineView(
    withPayloadJson payloadJson: String,
    inContainer container: UIView
  ) -> String? {
    do {
      return try core.mountInlineView(payloadJson: payloadJson, in: container)
    } catch let failure as NuxBridgeFailure where failure.code == "runtimeDetached" {
      return nil
    } catch {
      emitMountFailureOutcomeIfPossible(payloadJson: payloadJson, error: error)
      return nil
    }
  }

  @MainActor
  @objc public func unmountInlineView(withSessionId sessionId: String) {
    core.unmountInlineView(sessionId: sessionId)
  }

  @MainActor
  public func updateResources(sessionId: String, resourcesJson: String) throws {
    try core.updateResources(sessionId: sessionId, resourcesJson: resourcesJson)
  }

  @MainActor
  public func setColorScheme(sessionId: String, colorScheme: String) throws {
    try core.setColorScheme(sessionId: sessionId, colorScheme: colorScheme)
  }

  @MainActor
  public func updateHandlers(sessionId: String, handlersJson: String) throws {
    try core.updateHandlers(sessionId: sessionId, handlersJson: handlersJson)
  }

  @MainActor
  public func dismiss(sessionId: String, reason: String?) async {
    await core.dismiss(sessionId: sessionId, reason: reason)
  }

  @MainActor
  public func disposeView(sessionId: String) {
    core.disposeView(sessionId: sessionId)
  }

  public func completeExternCall(requestId: String, resultJson: String) {
    core.completeExternCall(requestId: requestId, resultJson: resultJson)
  }

  public func completeStoreProduct(requestId: String, responseJson: String) {
    core.completeStoreProduct(requestId: requestId, responseJson: responseJson)
  }

  public func completeStoreHas(requestId: String, responseJson: String) {
    core.completeStoreHas(requestId: requestId, responseJson: responseJson)
  }

  public func completeStoreStatus(requestId: String, status: String) {
    core.completeStoreStatus(requestId: requestId, status: status)
  }

  public static func bridgeFailure(_ code: String, _ message: String) -> NSError {
    NSError(domain: "ai.nuxie.reactnative", code: 1, userInfo: ["code": code, NSLocalizedDescriptionKey: message])
  }

  public static func errorCodeAndMessage(_ error: Error) -> (String, String) {
    let resolved = NuxBridgeWire.errorCodeAndMessage(error)
    return (resolved.code, resolved.message)
  }

  private func emitMountFailureOutcomeIfPossible(payloadJson: String, error: Error) {
    guard let obj = try? NuxBridgeWire.parseJSONObject(payloadJson, label: "startPayloadJson"),
          let sessionId = obj["sessionId"] as? String,
          !sessionId.isEmpty else {
      return
    }
    let (code, message) = Self.errorCodeAndMessage(error)
    let envelope: [String: Any] = [
      "standalone": true,
      "name": "nuxOutcome",
      "payload": [
        "sessionId": sessionId,
        "kind": "failed",
        "errorCode": code,
        "errorMessage": message,
      ],
    ]
    guard let json = try? NuxBridgeWire.encodeJSONString(envelope) else { return }
    let targets = lock.withLock { Array(emitters.values) }
    Task { @MainActor in
      for target in targets {
        target.emit(json)
      }
    }
  }
}
