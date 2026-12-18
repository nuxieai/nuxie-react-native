import Foundation
import UIKit
import Nux

/// Shared zero-cloud standalone Nux bridge used by both `NuxieBridge`
/// (TurboModule RPCs) and `NuxViewComponentView` (Fabric inline `<NuxView>`).
@objc(NuxStandaloneBridge)
public final class NuxStandaloneBridge: NSObject, @unchecked Sendable {
  @objc public static let shared = NuxStandaloneBridge()

  private struct ModalSession {
    let handle: NuxPresentationHandle
    var resources: [String: NuxValue]
    let colorScheme: NuxColorSchemeMode
    let registeredExternKeys: Set<NuxExternKey>
    let useDefaultAppAdapter: Bool
    let storeMode: String
    var requestedDismissReason: String?
  }

  private struct InlineSession {
    let viewController: NuxViewController
    var resources: [String: NuxValue]
    var storeMode: String
    var storeDelegate: (any NuxStoreDelegate)?
    var requestedDismissReason: String?
  }

  private enum ActiveSession {
    case modal(ModalSession)
    case inline(InlineSession)
  }

  private enum PendingInlineOp {
    case updateResources([String: NuxValue])
    case setColorScheme(NuxColorSchemeMode)
    case updateHandlers(String)
    case dismiss(String?)
  }

  private final class OutcomeFlag: @unchecked Sendable {
    var finished = false
  }

  private struct PendingExtern {
    let sessionId: String
    let continuation: CheckedContinuation<NuxExternResult, Never>
  }

  private struct PendingStoreProduct {
    let sessionId: String
    let continuation: CheckedContinuation<Result<NuxStoreProduct?, Error>, Never>
  }

  private struct PendingStoreHas {
    let sessionId: String
    let continuation: CheckedContinuation<Result<Bool, Error>, Never>
  }

  private struct PendingStoreStatus {
    let sessionId: String
    let continuation: CheckedContinuation<NuxStorePurchaseStatus, Never>
  }

  private let lock = NSLock()
  private var runtimeGeneration: UInt64 = 0
  private var emitters: [UUID: (String) -> Void] = [:]
  private var sessionEmitters: [String: UUID] = [:]
  private var sessionGenerations: [String: UInt64] = [:]
  private var invalidatedSessionIds: Set<String> = []
  private var invalidatedSessionOrder: [String] = []
  private var pendingExterns: [String: PendingExtern] = [:]
  private var pendingStoreProducts: [String: PendingStoreProduct] = [:]
  private var pendingStoreHas: [String: PendingStoreHas] = [:]
  private var pendingStoreStatuses: [String: PendingStoreStatus] = [:]

  @MainActor
  private var sessions: [String: ActiveSession] = [:]

  @MainActor
  private var inlineViews: [String: NuxViewController] = [:]

  @MainActor
  private var inlineContainers: [String: NuxRNInlineContainerView] = [:]

  @MainActor
  private var pendingInlineOps: [String: [PendingInlineOp]] = [:]

  private override init() {
    super.init()
  }

  public func registerEmitter(_ emitter: @escaping (String) -> Void) -> UUID {
    let token = UUID()
    lock.withLock { emitters[token] = emitter }
    return token
  }

  private func markSessionInvalidatedLocked(_ sessionId: String) {
    if invalidatedSessionIds.insert(sessionId).inserted {
      invalidatedSessionOrder.append(sessionId)
      if invalidatedSessionOrder.count > 256 {
        let evicted = invalidatedSessionOrder.removeFirst()
        invalidatedSessionIds.remove(evicted)
      }
    }
  }

  public func unregisterEmitter(_ token: UUID) {
    let (ownedSessions, isEmpty): ([String], Bool) = lock.withLock {
      emitters.removeValue(forKey: token)
      var matched: [String] = []
      for (sid, owner) in sessionEmitters where owner == token {
        matched.append(sid)
        sessionEmitters.removeValue(forKey: sid)
        sessionGenerations.removeValue(forKey: sid)
        markSessionInvalidatedLocked(sid)
      }
      return (matched, emitters.isEmpty)
    }
    if isEmpty {
      cancelAll(reason: "bridge_invalidated")
    } else if !ownedSessions.isEmpty {
      cancelSessions(ownedSessions, reason: "bridge_invalidated")
    }
  }

  private func emitStandaloneEvent(name: String, payload: [String: Any]) {
    let envelope: [String: Any] = [
      "standalone": true,
      "name": name,
      "payload": payload,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: envelope, options: []),
          let json = String(data: data, encoding: .utf8) else {
      return
    }
    let sessionId = payload["sessionId"] as? String
    let targets: [(String) -> Void] = lock.withLock {
      if let sessionId, let owner = sessionEmitters[sessionId], let direct = emitters[owner] {
        return [direct]
      }
      return Array(emitters.values)
    }
    Task { @MainActor in
      for target in targets {
        target(json)
      }
    }
  }

  // MARK: - TurboModule Entrypoints

  public func preload(sourceJson: String) async throws {
    let sourceObj = try Self.decodeJSONObject(sourceJson, label: "source")
    let bundle = try Self.parseBundle(sourceObj)
    _ = try await NuxLoader.shared.load(bundle)
  }

  @MainActor
  public func present(startPayloadJson: String, emitterToken: UUID? = nil) throws {
    let payload = try Self.decodeJSONObject(startPayloadJson, label: "startPayload")
    let parsed = try parseSessionStart(payload, isInline: false)
    guard let host = Self.topMostViewController() else {
      throw Self.bridgeFailure("noHostViewController", "No active iOS view controller is available to present Nux.")
    }
    lock.withLock {
      if let emitterToken {
        sessionEmitters[parsed.sessionId] = emitterToken
      }
      sessionGenerations[parsed.sessionId] = runtimeGeneration
    }
    let handle = NuxPresenter.present(
      parsed.bundle,
      from: host,
      configuration: parsed.configuration
    )
    if !parsed.outcomeFlag.finished {
      sessions[parsed.sessionId] = .modal(ModalSession(
        handle: handle,
        resources: parsed.initialResources,
        colorScheme: parsed.colorScheme,
        registeredExternKeys: parsed.registeredExternKeys,
        useDefaultAppAdapter: parsed.useDefaultAppAdapter,
        storeMode: parsed.storeMode,
        requestedDismissReason: nil
      ))
    } else {
      lock.withLock {
        sessionEmitters.removeValue(forKey: parsed.sessionId)
        sessionGenerations.removeValue(forKey: parsed.sessionId)
      }
    }
  }

  @MainActor
  public func registerInlineSession(sessionId: String, emitterToken: UUID?) {
    lock.withLock {
      if let emitterToken {
        sessionEmitters[sessionId] = emitterToken
      }
      sessionGenerations[sessionId] = runtimeGeneration
    }
    if sessions[sessionId] == nil && pendingInlineOps[sessionId] == nil {
      pendingInlineOps[sessionId] = []
    }
  }

  @MainActor
  @objc public func mountInlineView(withPayloadJson payloadJson: String, inContainer container: UIView) -> String? {
    do {
      let payload = try Self.decodeJSONObject(payloadJson, label: "startPayloadJson")
      let parsed = try parseSessionStart(payload, isInline: true)
      let validRegistration = lock.withLock { () -> Bool in
        guard !emitters.isEmpty,
              !invalidatedSessionIds.contains(parsed.sessionId),
              sessionGenerations[parsed.sessionId] == runtimeGeneration else {
          return false
        }
        return true
      }
      guard validRegistration else {
        pendingInlineOps.removeValue(forKey: parsed.sessionId)
        return nil
      }
      let vc = NuxViewController(bundle: parsed.bundle, configuration: parsed.configuration)
      inlineViews[parsed.sessionId] = vc
      if !parsed.outcomeFlag.finished {
        sessions[parsed.sessionId] = .inline(InlineSession(
          viewController: vc,
          resources: parsed.initialResources,
          storeMode: parsed.storeMode,
          storeDelegate: parsed.storeDelegate,
          requestedDismissReason: nil
        ))
      }
      let hostView = NuxRNInlineContainerView(frame: container.bounds, childViewController: vc)
      hostView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.addSubview(hostView)
      inlineContainers[parsed.sessionId] = hostView
      if let queued = pendingInlineOps.removeValue(forKey: parsed.sessionId), !queued.isEmpty, !parsed.outcomeFlag.finished {
        replayPendingInlineOps(sessionId: parsed.sessionId, ops: queued)
      }
      return parsed.sessionId
    } catch {
      if let payload = try? Self.decodeJSONObject(payloadJson, label: "startPayloadJson"),
         let sessionId = payload["sessionId"] as? String {
        pendingInlineOps.removeValue(forKey: sessionId)
        let (code, message) = Self.errorCodeAndMessage(error)
        emitStandaloneEvent(
          name: "nuxOutcome",
          payload: [
            "sessionId": sessionId,
            "kind": "failed",
            "errorCode": code,
            "errorMessage": message,
          ]
        )
        lock.withLock {
          sessionEmitters.removeValue(forKey: sessionId)
          sessionGenerations.removeValue(forKey: sessionId)
        }
      }
      return nil
    }
  }

  @MainActor
  private func replayPendingInlineOps(sessionId: String, ops: [PendingInlineOp]) {
    for op in ops {
      guard sessions[sessionId] != nil else { return }
      switch op {
      case .updateResources(let patch):
        if case .inline(var inline) = sessions[sessionId] {
          for (k, v) in patch { inline.resources[k] = v }
          sessions[sessionId] = .inline(inline)
          inline.viewController.updateResources(inline.resources)
        }
      case .setColorScheme(let mode):
        if case .inline(let inline) = sessions[sessionId] {
          inline.viewController.updateColorScheme(mode)
        }
      case .updateHandlers(let handlersJson):
        try? updateHandlers(sessionId: sessionId, handlersJson: handlersJson)
      case .dismiss(let reason):
        Task { @MainActor [weak self] in
          await self?.dismiss(sessionId: sessionId, reason: reason)
        }
        return
      }
    }
  }

  @MainActor
  @objc public func unmountInlineView(withSessionId sessionId: String) {
    disposeView(sessionId: sessionId)
  }

  @MainActor
  public func updateResources(sessionId: String, resourcesJson: String) throws {
    let rawMap = try Self.decodeJSONObject(resourcesJson, label: "resources")
    let patch = try Self.parseValueMap(rawMap)
    guard let session = sessions[sessionId] else {
      if pendingInlineOps[sessionId] != nil {
        pendingInlineOps[sessionId]?.append(.updateResources(patch))
      }
      return
    }
    switch session {
    case .modal(var modal):
      for (k, v) in patch { modal.resources[k] = v }
      sessions[sessionId] = .modal(modal)
      modal.handle.updateResources(modal.resources)
    case .inline(var inline):
      for (k, v) in patch { inline.resources[k] = v }
      sessions[sessionId] = .inline(inline)
      inline.viewController.updateResources(inline.resources)
    }
  }

  @MainActor
  public func setColorScheme(sessionId: String, colorScheme: String) throws {
    let mode = try Self.parseColorScheme(colorScheme)
    guard let session = sessions[sessionId] else {
      if pendingInlineOps[sessionId] != nil {
        pendingInlineOps[sessionId]?.append(.setColorScheme(mode))
      }
      return
    }
    switch session {
    case .modal(let modal):
      if modal.colorScheme != mode {
        throw Self.bridgeFailure(
          "unsupportedOperation",
          "iOS modal Nux presentations do not support changing colorScheme after start; pass colorScheme in NuxConfiguration."
        )
      }
    case .inline(let inline):
      inline.viewController.updateColorScheme(mode)
    }
  }

  @MainActor
  public func updateHandlers(sessionId: String, handlersJson: String) throws {
    let obj = try Self.decodeJSONObject(handlersJson, label: "handlers")
    let sendKeys = try Self.parseWireExternKeys(obj["sendKeys"] as? [[String: Any]] ?? [])
    let sourceKeys = try Self.parseWireExternKeys(obj["sourceKeys"] as? [[String: Any]] ?? [])
    let orderedKeys = Self.uniqueOrderedKeys(sendKeys, sourceKeys)
    let allKeys = Set(orderedKeys)

    guard let session = sessions[sessionId] else {
      if let storeMode = obj["storeMode"] as? String {
        try Self.validateStoreMode(storeMode)
      }
      if pendingInlineOps[sessionId] != nil {
        pendingInlineOps[sessionId]?.append(.updateHandlers(handlersJson))
      }
      return
    }
    switch session {
    case .modal(let modal):
      let useDefaultAppAdapter = (obj["useDefaultAppAdapter"] as? Bool) ?? modal.useDefaultAppAdapter
      let storeMode = (obj["storeMode"] as? String) ?? modal.storeMode
      try Self.validateStoreMode(storeMode)
      if modal.registeredExternKeys != allKeys
        || modal.useDefaultAppAdapter != useDefaultAppAdapter
        || modal.storeMode != storeMode {
        throw Self.bridgeFailure(
          "unsupportedOperation",
          "iOS modal Nux presentations do not support changing registered extern keys or host adapters after start; swap handler callbacks with the same keys."
        )
      }
    case .inline(var inline):
      let useDefaultAppAdapter = (obj["useDefaultAppAdapter"] as? Bool) ?? true
      let storeMode = (obj["storeMode"] as? String) ?? inline.storeMode
      try Self.validateStoreMode(storeMode)
      let storeDelegate: (any NuxStoreDelegate)?
      if storeMode == inline.storeMode {
        storeDelegate = inline.storeDelegate
      } else {
        storeDelegate = try makeStoreDelegate(sessionId: sessionId, storeMode: storeMode)
        inline.storeMode = storeMode
        inline.storeDelegate = storeDelegate
        sessions[sessionId] = .inline(inline)
      }
      let sendHandlers = makeExternHandlers(sessionId: sessionId, kind: "send", keys: orderedKeys)
      let sourceHandlers = makeExternHandlers(sessionId: sessionId, kind: "source", keys: orderedKeys)
      let appAdapter: (any NuxAppAdapter)? = useDefaultAppAdapter ? NuxDefaultAppAdapter() : nil
      inline.viewController.updateAdapters(
        sendHandlers: sendHandlers,
        sourceHandlers: sourceHandlers,
        app: appAdapter,
        store: storeDelegate
      )
    }
  }

  @MainActor
  public func dismiss(sessionId: String, reason: String?) async {
    guard let session = sessions[sessionId] else {
      if pendingInlineOps[sessionId] != nil {
        pendingInlineOps[sessionId]?.append(.dismiss(reason))
      }
      return
    }
    let normalizedReason = reason?.isEmpty == false ? reason : nil
    switch session {
    case .modal(var modal):
      modal.requestedDismissReason = normalizedReason
      sessions[sessionId] = .modal(modal)
      await modal.handle.dismiss()
    case .inline(var inline):
      inline.requestedDismissReason = normalizedReason
      sessions[sessionId] = .inline(inline)
      await inline.viewController.dismissExperience()
    }
    sessions.removeValue(forKey: sessionId)
    cancelPending(sessionId: sessionId, reason: normalizedReason ?? "dismissed")
  }

  @MainActor
  public func disposeView(sessionId: String) {
    pendingInlineOps.removeValue(forKey: sessionId)
    let removedSession = sessions.removeValue(forKey: sessionId)
    let vc = inlineViews.removeValue(forKey: sessionId) ?? {
      if case .inline(let inline) = removedSession { return inline.viewController }
      return nil
    }()
    if let vc {
      if vc.parent != nil {
        vc.willMove(toParent: nil)
        vc.removeFromParent()
      }
      vc.view.removeFromSuperview()
      vc.teardown()
    }
    if let hostView = inlineContainers.removeValue(forKey: sessionId) {
      hostView.removeFromSuperview()
    }
    lock.withLock {
      sessionEmitters.removeValue(forKey: sessionId)
      sessionGenerations.removeValue(forKey: sessionId)
    }
    cancelPending(sessionId: sessionId, reason: "view_disposed")
  }

  public func completeExternCall(requestId: String, resultJson: String) {
    let pending = lock.withLock { pendingExterns.removeValue(forKey: requestId) }
    pending?.continuation.resume(returning: Self.parseExternResult(resultJson))
  }

  public func completeStoreProduct(requestId: String, responseJson: String) {
    let pending = lock.withLock { pendingStoreProducts.removeValue(forKey: requestId) }
    pending?.continuation.resume(returning: Self.parseStoreProductResponse(responseJson))
  }

  public func completeStoreHas(requestId: String, responseJson: String) {
    let pending = lock.withLock { pendingStoreHas.removeValue(forKey: requestId) }
    pending?.continuation.resume(returning: Self.parseStoreHasResponse(responseJson))
  }

  public func completeStoreStatus(requestId: String, status: String) {
    let pending = lock.withLock { pendingStoreStatuses.removeValue(forKey: requestId) }
    pending?.continuation.resume(returning: NuxStorePurchaseStatus(rawValue: status) ?? .failed)
  }

  private func cancelSessions(_ sessionIds: [String], reason: String) {
    for sid in sessionIds {
      cancelPending(sessionId: sid, reason: reason)
    }
    Task { @MainActor [weak self] in
      guard let self else { return }
      for sid in sessionIds {
        _ = self.lock.withLock { self.sessionGenerations.removeValue(forKey: sid) }
        self.pendingInlineOps.removeValue(forKey: sid)
        let removed = self.sessions.removeValue(forKey: sid)
        switch removed {
        case .modal(let modal):
          modal.handle.teardown()
        case .inline:
          self.disposeView(sessionId: sid)
        case nil:
          if self.inlineViews[sid] != nil || self.inlineContainers[sid] != nil {
            self.disposeView(sessionId: sid)
          }
        }
      }
    }
  }

  private func cancelAll(reason: String) {
    let (cutoffGeneration, externs, products, hasCalls, statuses) = lock.withLock {
      let cutoff = runtimeGeneration
      runtimeGeneration &+= 1
      for sid in sessionEmitters.keys {
        markSessionInvalidatedLocked(sid)
      }
      for (sid, gen) in sessionGenerations where gen <= cutoff {
        markSessionInvalidatedLocked(sid)
      }
      let snapshot = (
        cutoff,
        Array(pendingExterns.values),
        Array(pendingStoreProducts.values),
        Array(pendingStoreHas.values),
        Array(pendingStoreStatuses.values)
      )
      pendingExterns.removeAll()
      pendingStoreProducts.removeAll()
      pendingStoreHas.removeAll()
      pendingStoreStatuses.removeAll()
      sessionEmitters.removeAll()
      return snapshot
    }
    externs.forEach {
      $0.continuation.resume(returning: .failure(code: .refused, reason: reason, message: "React Native bridge detached."))
    }
    products.forEach { $0.continuation.resume(returning: .failure(NuxStoreError.other(reason))) }
    hasCalls.forEach { $0.continuation.resume(returning: .failure(NuxStoreError.other(reason))) }
    statuses.forEach { $0.continuation.resume(returning: .failed) }
    Task { @MainActor [weak self] in
      guard let self else { return }
      var candidateIds = Set<String>()
      candidateIds.formUnion(self.sessions.keys)
      candidateIds.formUnion(self.pendingInlineOps.keys)
      candidateIds.formUnion(self.inlineViews.keys)
      candidateIds.formUnion(self.inlineContainers.keys)
      let departingIds: [String] = self.lock.withLock {
        candidateIds.formUnion(self.sessionGenerations.keys)
        let stale = candidateIds.filter { sid in
          (self.sessionGenerations[sid] ?? 0) <= cutoffGeneration
        }
        for sid in stale {
          self.sessionGenerations.removeValue(forKey: sid)
        }
        return Array(stale)
      }
      var activeSessions: [ActiveSession] = []
      var views: [NuxViewController] = []
      var containers: [NuxRNInlineContainerView] = []
      for sid in departingIds {
        if let session = self.sessions.removeValue(forKey: sid) {
          activeSessions.append(session)
        }
        self.pendingInlineOps.removeValue(forKey: sid)
        if let vc = self.inlineViews.removeValue(forKey: sid) {
          views.append(vc)
        }
        if let hostView = self.inlineContainers.removeValue(forKey: sid) {
          containers.append(hostView)
        }
      }
      for session in activeSessions {
        if case .modal(let modal) = session {
          modal.handle.teardown()
        }
      }
      for vc in views {
        if vc.parent != nil {
          vc.willMove(toParent: nil)
          vc.removeFromParent()
        }
        vc.view.removeFromSuperview()
        vc.teardown()
      }
      for hostView in containers {
        hostView.removeFromSuperview()
      }
    }
  }

  private func cancelPending(sessionId: String, reason: String) {
    let (externs, products, hasCalls, statuses) = lock.withLock {
      var matchedExterns: [PendingExtern] = []
      for (k, v) in pendingExterns where v.sessionId == sessionId {
        matchedExterns.append(v); pendingExterns.removeValue(forKey: k)
      }
      var matchedProducts: [PendingStoreProduct] = []
      for (k, v) in pendingStoreProducts where v.sessionId == sessionId {
        matchedProducts.append(v); pendingStoreProducts.removeValue(forKey: k)
      }
      var matchedHas: [PendingStoreHas] = []
      for (k, v) in pendingStoreHas where v.sessionId == sessionId {
        matchedHas.append(v); pendingStoreHas.removeValue(forKey: k)
      }
      var matchedStatuses: [PendingStoreStatus] = []
      for (k, v) in pendingStoreStatuses where v.sessionId == sessionId {
        matchedStatuses.append(v); pendingStoreStatuses.removeValue(forKey: k)
      }
      return (matchedExterns, matchedProducts, matchedHas, matchedStatuses)
    }
    externs.forEach {
      $0.continuation.resume(returning: .failure(code: .refused, reason: reason, message: "Standalone Nux session ended."))
    }
    products.forEach { $0.continuation.resume(returning: .failure(NuxStoreError.other(reason))) }
    hasCalls.forEach { $0.continuation.resume(returning: .failure(NuxStoreError.other(reason))) }
    statuses.forEach { $0.continuation.resume(returning: .failed) }
  }

  // MARK: - Extern & Store Callbacks

  private func isSessionLiveLocked(_ sessionId: String) -> Bool {
    guard !emitters.isEmpty else { return false }
    if invalidatedSessionIds.contains(sessionId) { return false }
    if let generation = sessionGenerations[sessionId], generation < runtimeGeneration {
      return false
    }
    return true
  }

  private func invokeExtern(
    sessionId: String,
    kind: String,
    key: NuxExternKey,
    arguments: [String: NuxValue]
  ) async -> NuxExternResult {
    let requestId = UUID().uuidString
    var payload: [String: Any] = [
      "requestId": requestId,
      "sessionId": sessionId,
      "kind": kind,
      "name": key.name,
      "awaited": kind == "source",
      "arguments": arguments.mapValues(Self.encodeValue),
    ]
    if let library = key.library {
      payload["library"] = library
    }
    if kind == "source" {
      payload["expiresAtMs"] = Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) + 30_000
    }
    return await withCheckedContinuation { continuation in
      let admitted = lock.withLock { () -> Bool in
        guard isSessionLiveLocked(sessionId) else { return false }
        pendingExterns[requestId] = PendingExtern(sessionId: sessionId, continuation: continuation)
        return true
      }
      guard admitted else {
        continuation.resume(returning: .failure(
          code: .refused,
          reason: "bridge_invalidated",
          message: "React Native bridge detached."
        ))
        return
      }
      emitStandaloneEvent(name: "nuxExternCall", payload: payload)
      Task { [weak self] in
        try? await Task.sleep(nanoseconds: 30_000_000_000)
        guard let self else { return }
        let expired = self.lock.withLock { self.pendingExterns.removeValue(forKey: requestId) }
        expired?.continuation.resume(returning: .failure(
          code: .timeout,
          reason: "extern_timeout",
          message: "JavaScript handler for \(key.displayName) timed out."
        ))
      }
    }
  }

  fileprivate func requestStoreProduct(sessionId: String, productId: String) async throws -> NuxStoreProduct? {
    let requestId = UUID().uuidString
    let expiresAtMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) + 30_000
    let result: Result<NuxStoreProduct?, Error> = await withCheckedContinuation { continuation in
      let admitted = lock.withLock { () -> Bool in
        guard isSessionLiveLocked(sessionId) else { return false }
        pendingStoreProducts[requestId] = PendingStoreProduct(sessionId: sessionId, continuation: continuation)
        return true
      }
      guard admitted else {
        continuation.resume(returning: .failure(NuxStoreError.other("bridge_invalidated")))
        return
      }
      emitStandaloneEvent(name: "nuxStoreRequest", payload: [
        "requestId": requestId,
        "sessionId": sessionId,
        "operation": "product",
        "productId": productId,
        "expiresAtMs": expiresAtMs,
      ])
      Task { [weak self] in
        try? await Task.sleep(nanoseconds: 30_000_000_000)
        guard let self else { return }
        let expired = self.lock.withLock { self.pendingStoreProducts.removeValue(forKey: requestId) }
        expired?.continuation.resume(returning: .failure(NuxStoreError.timeout))
      }
    }
    return try result.get()
  }

  fileprivate func requestStoreHas(sessionId: String, productId: String) async throws -> Bool {
    let requestId = UUID().uuidString
    let expiresAtMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) + 30_000
    let result: Result<Bool, Error> = await withCheckedContinuation { continuation in
      let admitted = lock.withLock { () -> Bool in
        guard isSessionLiveLocked(sessionId) else { return false }
        pendingStoreHas[requestId] = PendingStoreHas(sessionId: sessionId, continuation: continuation)
        return true
      }
      guard admitted else {
        continuation.resume(returning: .failure(NuxStoreError.other("bridge_invalidated")))
        return
      }
      emitStandaloneEvent(name: "nuxStoreRequest", payload: [
        "requestId": requestId,
        "sessionId": sessionId,
        "operation": "has",
        "productId": productId,
        "expiresAtMs": expiresAtMs,
      ])
      Task { [weak self] in
        try? await Task.sleep(nanoseconds: 30_000_000_000)
        guard let self else { return }
        let expired = self.lock.withLock { self.pendingStoreHas.removeValue(forKey: requestId) }
        expired?.continuation.resume(returning: .failure(NuxStoreError.timeout))
      }
    }
    return try result.get()
  }

  fileprivate func requestStoreStatus(
    sessionId: String,
    operation: String,
    productId: String?
  ) async -> NuxStorePurchaseStatus {
    let requestId = UUID().uuidString
    let expiresAtMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) + 120_000
    var payload: [String: Any] = [
      "requestId": requestId,
      "sessionId": sessionId,
      "operation": operation,
      "expiresAtMs": expiresAtMs,
    ]
    if let productId { payload["productId"] = productId }
    return await withCheckedContinuation { continuation in
      let admitted = lock.withLock { () -> Bool in
        guard isSessionLiveLocked(sessionId) else { return false }
        pendingStoreStatuses[requestId] = PendingStoreStatus(sessionId: sessionId, continuation: continuation)
        return true
      }
      guard admitted else {
        continuation.resume(returning: .failed)
        return
      }
      emitStandaloneEvent(name: "nuxStoreRequest", payload: payload)
      Task { [weak self] in
        try? await Task.sleep(nanoseconds: 120_000_000_000)
        guard let self else { return }
        let expired = self.lock.withLock { self.pendingStoreStatuses.removeValue(forKey: requestId) }
        expired?.continuation.resume(returning: .failed)
      }
    }
  }

  // MARK: - Wire Parsing

  private struct ParsedSessionStart {
    let sessionId: String
    let bundle: NuxBundle
    let configuration: NuxConfiguration
    let initialResources: [String: NuxValue]
    let colorScheme: NuxColorSchemeMode
    let registeredExternKeys: Set<NuxExternKey>
    let useDefaultAppAdapter: Bool
    let storeMode: String
    let storeDelegate: (any NuxStoreDelegate)?
    let outcomeFlag: OutcomeFlag
  }

  private func parseSessionStart(_ payload: [String: Any], isInline: Bool) throws -> ParsedSessionStart {
    guard let sessionId = payload["sessionId"] as? String, !sessionId.isEmpty else {
      throw Self.bridgeFailure("invalidArgument", "Missing standalone sessionId.")
    }
    guard let sourceObj = payload["source"] as? [String: Any] else {
      throw Self.bridgeFailure("invalidArgument", "Missing standalone source.")
    }
    let bundle = try Self.parseBundle(sourceObj)
    let resources = try (payload["resources"] as? [String: Any]).map(Self.parseValueMap) ?? [:]
    let startEvent = payload["startEvent"] as? String
    let startArguments = try (payload["startArguments"] as? [String: Any]).map(Self.parseValueMap) ?? [:]
    let presentationMode = try Self.parsePresentationMode(payload["presentationMode"] as? String ?? "automatic")
    if !isInline && presentationMode == .inlineOnly {
      throw Self.bridgeFailure(
        "unsupportedOperation",
        "Modal Nux.present does not support presentationMode 'inline_only'; use <NuxView> or 'automatic'/'native_modals'."
      )
    }
    let colorScheme = try Self.parseColorScheme(payload["colorScheme"] as? String ?? "system")
    let persistenceURL = (payload["persistencePath"] as? String).flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
    let useDefaultAppAdapter = (payload["useDefaultAppAdapter"] as? Bool) ?? true
    let storeMode = (payload["storeMode"] as? String) ?? "default"
    try Self.validateStoreMode(storeMode)
    let storeDelegate = try makeStoreDelegate(sessionId: sessionId, storeMode: storeMode)
    let sendKeys = try Self.parseWireExternKeys(payload["sendKeys"] as? [[String: Any]] ?? [])
    let sourceKeys = try Self.parseWireExternKeys(payload["sourceKeys"] as? [[String: Any]] ?? [])
    let orderedKeys = Self.uniqueOrderedKeys(sendKeys, sourceKeys)
    let outcomeFlag = OutcomeFlag()

    let configuration = NuxConfiguration(
      resources: resources,
      startEvent: startEvent,
      startArguments: startArguments,
      presentationMode: presentationMode,
      colorScheme: colorScheme,
      persistenceURL: persistenceURL,
      loader: NuxLoader.shared,
      app: useDefaultAppAdapter ? NuxDefaultAppAdapter() : nil,
      store: storeDelegate,
      sendHandlers: makeExternHandlers(sessionId: sessionId, kind: "send", keys: orderedKeys),
      sourceHandlers: makeExternHandlers(sessionId: sessionId, kind: "source", keys: orderedKeys),
      onOutcome: { [weak self] outcome in
        outcomeFlag.finished = true
        guard let self else { return }
        let removed = self.sessions.removeValue(forKey: sessionId)
        let requestedReason: String? = switch removed {
        case .modal(let modal): modal.requestedDismissReason
        case .inline(let inline): inline.requestedDismissReason
        case nil: nil
        }
        let resolvedOutcome: NuxOutcome = switch outcome {
        case .dismissed(let reason) where reason == nil && requestedReason != nil:
          .dismissed(reason: requestedReason)
        default:
          outcome
        }
        self.cancelPending(sessionId: sessionId, reason: "session_ended")
        self.emitStandaloneEvent(
          name: "nuxOutcome",
          payload: Self.encodeOutcomePayload(sessionId: sessionId, outcome: resolvedOutcome)
        )
        self.lock.withLock {
          self.sessionEmitters.removeValue(forKey: sessionId)
          self.sessionGenerations.removeValue(forKey: sessionId)
        }
      }
    )
    return ParsedSessionStart(
      sessionId: sessionId,
      bundle: bundle,
      configuration: configuration,
      initialResources: resources,
      colorScheme: colorScheme,
      registeredExternKeys: Set(orderedKeys),
      useDefaultAppAdapter: useDefaultAppAdapter,
      storeMode: storeMode,
      storeDelegate: storeDelegate,
      outcomeFlag: outcomeFlag
    )
  }

  private static func uniqueOrderedKeys(_ first: [NuxExternKey], _ second: [NuxExternKey]) -> [NuxExternKey] {
    var seen: Set<NuxExternKey> = []
    var result: [NuxExternKey] = []
    for key in first + second where seen.insert(key).inserted {
      result.append(key)
    }
    return result
  }

  private static func validateStoreMode(_ storeMode: String) throws {
    guard storeMode == "default" || storeMode == "disabled" || storeMode == "custom" else {
      throw bridgeFailure("invalidArgument", "Unknown storeMode '\(storeMode)'.")
    }
  }

  private func makeExternHandlers(
    sessionId: String,
    kind: String,
    keys: [NuxExternKey]
  ) -> [NuxExternKey: NuxExternHandler] {
    var handlers: [NuxExternKey: NuxExternHandler] = [:]
    for key in keys {
      handlers[key] = { [weak self] arguments in
        guard let self else {
          return .failure(code: .refused, reason: "bridge_detached", message: "React Native bridge detached.")
        }
        return await self.invokeExtern(sessionId: sessionId, kind: kind, key: key, arguments: arguments)
      }
    }
    return handlers
  }

  private func makeStoreDelegate(sessionId: String, storeMode: String) throws -> (any NuxStoreDelegate)? {
    switch storeMode {
    case "default": return NuxStoreKitAdapter()
    case "disabled": return nil
    case "custom": return RNNuxStoreDelegate(sessionId: sessionId, bridge: self)
    default: throw Self.bridgeFailure("invalidArgument", "Unknown storeMode '\(storeMode)'.")
    }
  }

  private static func parseBundle(_ object: [String: Any]) throws -> NuxBundle {
    guard let kind = object["kind"] as? String else {
      throw bridgeFailure("invalidArgument", "Missing NuxSource kind.")
    }
    switch kind {
    case "app_bundle":
      guard let name = object["name"] as? String, !name.isEmpty else {
        throw bridgeFailure("invalidArgument", "Missing app_bundle name.")
      }
      return .appBundle(named: name, in: .main)
    case "directory":
      guard let path = object["path"] as? String, !path.isEmpty else {
        throw bridgeFailure("invalidArgument", "Missing directory path.")
      }
      return .localDirectory(url: URL(fileURLWithPath: path), trust: try parseTrustPolicy(object["trust"] as? [String: Any]))
    case "archive":
      guard let path = object["path"] as? String, !path.isEmpty else {
        throw bridgeFailure("invalidArgument", "Missing archive path.")
      }
      return .archive(url: URL(fileURLWithPath: path), trust: try parseTrustPolicy(object["trust"] as? [String: Any]))
    case "remote":
      guard let urlString = object["url"] as? String, let url = URL(string: urlString) else {
        throw bridgeFailure("invalidURL", "Invalid remote NuxSource URL.")
      }
      let trustObj = object["trust"] as? [String: Any]
      if (trustObj?["kind"] as? String) == "development",
         let allowLoopback = trustObj?["allowLoopbackHttp"] as? Bool,
         !allowLoopback,
         url.scheme?.lowercased() == "http" {
        throw bridgeFailure("invalidURL", "Loopback HTTP is disabled by NuxTrustPolicy.development(allowLoopbackHttp: false).")
      }
      return .remote(
        url: url,
        trust: try parseTrustPolicy(trustObj),
        cache: try parseCachePolicy(object["cachePolicy"] as? String ?? "cache_first_then_refresh")
      )
    default:
      throw bridgeFailure("invalidArgument", "Unsupported NuxSource kind '\(kind)'.")
    }
  }

  private static func parseTrustPolicy(_ object: [String: Any]?) throws -> NuxTrustPolicy {
    guard let object, let kind = object["kind"] as? String else {
      throw bridgeFailure("invalidTrustPolicy", "Missing NuxTrustPolicy kind.")
    }
    switch kind {
    case "app_bundle": return .appBundle
    case "development": return .development
    case "unsigned_remote_unsafe": return .unsignedRemoteUnsafe(allowHostExterns: false)
    case "signed":
      guard let entries = object["publicKeys"] as? [[String: Any]], !entries.isEmpty else {
        throw bridgeFailure("invalidTrustPolicy", "Signed policy requires publicKeys.")
      }
      let keys = try entries.map { entry -> NuxPublicKey in
        guard let keyText = entry["key"] as? String else {
          throw bridgeFailure("invalidPublicKey", "Missing public key text.")
        }
        return try NuxPublicKey(id: entry["id"] as? String, nuxpub: keyText)
      }
      guard let bundleId = object["bundleId"] as? String, !bundleId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw bridgeFailure("invalidTrustPolicy", "Signed policy requires a non-empty bundleId.")
      }
      let minimumVersion: UInt64?
      if let rawMin = object["minimumVersion"] as? NSNumber {
        let intVal = rawMin.int64Value
        guard intVal >= 1 else { throw bridgeFailure("invalidTrustPolicy", "minimumVersion must be >= 1.") }
        minimumVersion = UInt64(intVal)
      } else {
        minimumVersion = nil
      }
      let enforceExpiration = (object["enforceExpiration"] as? Bool) ?? true
      let clockSkewMs = (object["clockSkewToleranceMs"] as? NSNumber)?.doubleValue ?? 300_000.0
      let enforceMonotonic = (object["enforceMonotonicVersion"] as? Bool) ?? false
      let antiRollback: NuxAntiRollbackConfiguration? = enforceMonotonic
        ? NuxAntiRollbackConfiguration(
            trustDomain: object["antiRollbackTrustDomain"] as? String,
            storageURL: (object["watermarkStoragePath"] as? String).flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
          )
        : nil
      return .signed(
        publicKeys: keys,
        bundleId: bundleId,
        minimumVersion: minimumVersion,
        enforceExpiration: enforceExpiration,
        clockSkewTolerance: clockSkewMs / 1000.0,
        antiRollback: antiRollback
      )
    default:
      throw bridgeFailure("invalidTrustPolicy", "Unknown NuxTrustPolicy kind '\(kind)'.")
    }
  }

  private static func parseCachePolicy(_ value: String) throws -> NuxCachePolicy {
    switch value {
    case "cache_first_then_refresh": return .cacheFirstThenRefresh
    case "network_first_with_fallback": return .networkFirstWithFallback
    case "cache_only": return .cacheOnly
    default: throw bridgeFailure("invalidArgument", "Unknown NuxCachePolicy '\(value)'.")
    }
  }

  private static func parsePresentationMode(_ value: String) throws -> NuxPresentationMode {
    switch value {
    case "automatic": return .automatic
    case "inline_only": return .inlineOnly
    case "native_modals": return .nativeModals
    default: throw bridgeFailure("invalidArgument", "Unknown NuxPresentationMode '\(value)'.")
    }
  }

  private static func parseColorScheme(_ value: String) throws -> NuxColorSchemeMode {
    switch value {
    case "system": return .system
    case "light": return .light
    case "dark": return .dark
    default: throw bridgeFailure("invalidArgument", "Unknown NuxColorSchemeMode '\(value)'.")
    }
  }

  private static func parseWireExternKeys(_ raw: [[String: Any]]) throws -> [NuxExternKey] {
    try raw.map { entry in
      guard let name = entry["name"] as? String, !name.isEmpty else {
        throw bridgeFailure("invalidArgument", "Extern key requires a non-empty name.")
      }
      return NuxExternKey(library: entry["library"] as? String, name: name)
    }
  }

  private static func decodeJSONObject(_ text: String, label: String) throws -> [String: Any] {
    guard let data = text.data(using: .utf8),
          let obj = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
      throw bridgeFailure("invalidValue", "Expected JSON object for \(label).")
    }
    return obj
  }

  private static func parseValueMap(_ raw: [String: Any]) throws -> [String: NuxValue] {
    var result: [String: NuxValue] = [:]
    for (k, v) in raw { result[k] = try parseValue(v, depth: 0) }
    return result
  }

  private static func parseValue(_ raw: Any, depth: Int) throws -> NuxValue {
    guard depth <= 64 else { throw bridgeFailure("invalidValue", "NuxValue exceeds maximum nesting depth.") }
    guard let obj = raw as? [String: Any], let tag = obj["t"] as? String else {
      throw bridgeFailure("invalidValue", "Malformed tagged NuxValue.")
    }
    switch tag {
    case "null": return .null
    case "bool":
      guard let num = obj["v"] as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else {
        throw bridgeFailure("invalidValue", "Expected bool in tagged NuxValue.")
      }
      return .bool(num.boolValue)
    case "number":
      guard let num = obj["v"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID(), num.doubleValue.isFinite else {
        throw bridgeFailure("invalidValue", "Expected finite number in tagged NuxValue.")
      }
      return .number(num.doubleValue)
    case "string":
      guard let text = obj["v"] as? String else { throw bridgeFailure("invalidValue", "Expected string in tagged NuxValue.") }
      return .string(text)
    case "duration_ms":
      guard let num = obj["v"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
        throw bridgeFailure("invalidValue", "Expected integer milliseconds for duration_ms.")
      }
      return .durationMilliseconds(num.int64Value)
    case "moment_ms":
      guard let num = obj["v"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
        throw bridgeFailure("invalidValue", "Expected integer milliseconds for moment_ms.")
      }
      return .momentMilliseconds(num.int64Value)
    case "list":
      guard let items = obj["v"] as? [Any] else { throw bridgeFailure("invalidValue", "Expected array in NuxValue.list.") }
      return .list(try items.map { try parseValue($0, depth: depth + 1) })
    case "record":
      guard let fields = obj["v"] as? [String: Any] else { throw bridgeFailure("invalidValue", "Expected object in NuxValue.record.") }
      var mapped: [String: NuxValue] = [:]
      for (k, v) in fields { mapped[k] = try parseValue(v, depth: depth + 1) }
      return .record(mapped)
    default:
      throw bridgeFailure("invalidValue", "Unknown tagged NuxValue tag '\(tag)'.")
    }
  }

  private static func encodeValue(_ value: NuxValue) -> [String: Any] {
    switch value {
    case .null: return ["t": "null"]
    case .bool(let flag): return ["t": "bool", "v": flag]
    case .number(let num): return ["t": "number", "v": num.isFinite ? num : 0.0]
    case .string(let text): return ["t": "string", "v": text]
    case .durationMilliseconds(let ms): return ["t": "duration_ms", "v": ms]
    case .momentMilliseconds(let ms): return ["t": "moment_ms", "v": ms]
    case .list(let items): return ["t": "list", "v": items.map(encodeValue)]
    case .record(let fields): return ["t": "record", "v": fields.mapValues(encodeValue)]
    }
  }

  private static func parseExternResult(_ resultJson: String) -> NuxExternResult {
    guard let obj = try? decodeJSONObject(resultJson, label: "externResult") else {
      return .failure(code: .shape, reason: "invalid_extern_result", message: "Malformed extern result JSON.")
    }
    switch obj["kind"] as? String {
    case "ok":
      guard let valueObj = obj["value"] else { return .ok(nil) }
      do { return .ok(try parseValue(valueObj, depth: 0)) }
      catch { return .failure(code: .shape, reason: "invalid_extern_value", message: error.localizedDescription) }
    case "fields":
      guard let items = obj["fields"] as? [Any] else {
        return .failure(code: .shape, reason: "invalid_extern_fields", message: "Missing extern fields.")
      }
      do { return .fields(try items.map { try parseValue($0, depth: 0) }) }
      catch { return .failure(code: .shape, reason: "invalid_extern_fields", message: error.localizedDescription) }
    default:
      let code = (obj["code"] as? String).flatMap(NuxFailureCode.init(rawValue:)) ?? .error
      return .failure(
        code: code,
        reason: (obj["reason"] as? String) ?? "extern_failed",
        message: (obj["message"] as? String) ?? "JavaScript extern handler failed."
      )
    }
  }

  private static func parseStoreProductResponse(_ json: String) -> Result<NuxStoreProduct?, Error> {
    guard let obj = try? decodeJSONObject(json, label: "storeProduct") else {
      return .failure(NuxStoreError.other("Malformed store product response."))
    }
    if let errorCode = obj["errorCode"] as? String {
      return .failure(parseStoreError(code: errorCode, message: obj["errorMessage"] as? String))
    }
    guard (obj["found"] as? Bool) == true, let raw = obj["product"] as? [String: Any],
          let id = raw["id"] as? String, let title = raw["title"] as? String, let price = raw["price"] as? String else {
      return .success(nil)
    }
    let offer: NuxStoreOffer? = (raw["offer"] as? [String: Any]).flatMap { rawOffer in
      guard let kind = (rawOffer["kind"] as? String).flatMap(NuxStoreOfferKind.init(rawValue:)) else { return nil }
      return NuxStoreOffer(
        kind: kind,
        price: rawOffer["price"] as? String,
        period: rawOffer["period"] as? String,
        units: (rawOffer["units"] as? NSNumber)?.doubleValue,
        periods: (rawOffer["periods"] as? NSNumber)?.doubleValue,
        eligible: (rawOffer["eligible"] as? Bool) ?? true
      )
    }
    return .success(NuxStoreProduct(
      id: id,
      title: title,
      price: price,
      period: (raw["period"] as? String) ?? "",
      perMonth: raw["perMonth"] as? String,
      owned: (raw["owned"] as? Bool) ?? false,
      offer: offer
    ))
  }

  private static func parseStoreHasResponse(_ json: String) -> Result<Bool, Error> {
    guard let obj = try? decodeJSONObject(json, label: "storeHas") else {
      return .failure(NuxStoreError.other("Malformed store entitlement response."))
    }
    if let errorCode = obj["errorCode"] as? String {
      return .failure(parseStoreError(code: errorCode, message: obj["errorMessage"] as? String))
    }
    return .success((obj["owned"] as? Bool) ?? false)
  }

  private static func parseStoreError(code: String, message: String?) -> NuxStoreError {
    switch code {
    case "offline": return .offline
    case "timeout": return .timeout
    default: return .other(message ?? "Store lookup failed.")
    }
  }

  private static func encodeOutcomePayload(sessionId: String, outcome: NuxOutcome) -> [String: Any] {
    switch outcome {
    case .exited:
      return ["sessionId": sessionId, "kind": "exited"]
    case .dismissed(let reason):
      var payload: [String: Any] = ["sessionId": sessionId, "kind": "dismissed"]
      if let reason { payload["reason"] = reason }
      return payload
    case .failed(let error):
      let (code, message) = errorCodeAndMessage(error)
      return ["sessionId": sessionId, "kind": "failed", "errorCode": code, "errorMessage": message]
    }
  }

  public static func bridgeFailure(_ code: String, _ message: String) -> NSError {
    NSError(domain: "ai.nuxie.reactnative", code: 1, userInfo: ["code": code, NSLocalizedDescriptionKey: message])
  }

  public static func errorCodeAndMessage(_ error: Error) -> (String, String) {
    let nsError = error as NSError
    if let code = nsError.userInfo["code"] as? String {
      return (code, nsError.localizedDescription)
    }
    if let nuxError = error as? NuxError {
      let code: String = switch nuxError {
      case .invalidPublicKey: "invalidPublicKey"
      case .invalidTrustPolicy: "invalidTrustPolicy"
      case .bundleNotFound: "bundleNotFound"
      case .outsideAppBundle: "outsideAppBundle"
      case .symlinkRejected: "symlinkRejected"
      case .invalidURL: "invalidURL"
      case .redirectBlocked: "redirectBlocked"
      case .offline: "offline"
      case .networkError: "networkError"
      case .httpStatus: "httpStatus"
      case .missingSignature: "missingSignature"
      case .invalidSignature: "invalidSignature"
      case .invalidManifest: "invalidManifest"
      case .unsupportedPlanFormat: "unsupportedPlanFormat"
      case .unsupportedEngineApi: "unsupportedEngineApi"
      case .bundleIdMismatch: "bundleIdMismatch"
      case .versionTooLow: "versionTooLow"
      case .rollbackRejected: "rollbackRejected"
      case .expired: "expired"
      case .invalidArchive: "invalidArchive"
      case .limitExceeded: "limitExceeded"
      case .integrityMismatch: "integrityMismatch"
      case .invalidShaderAsset: "invalidShaderAsset"
      case .untrustedFeature: "untrustedFeature"
      case .cacheCorrupt: "cacheCorrupt"
      case .cacheMiss: "cacheMiss"
      case .invalidValue: "invalidValue"
      case .ioError: "ioError"
      case .startFailed: "startFailed"
      case .machineFault(let faultCode, _): faultCode
      case .unsupportedPlatform: "unsupportedPlatform"
      }
      return (code, nuxError.errorDescription ?? String(describing: nuxError))
    }
    return ("nuxError", error.localizedDescription)
  }

  @MainActor
  private static func topMostViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let activeScene = scenes.first { $0.activationState == .foregroundActive }
      ?? scenes.first { $0.activationState == .foregroundInactive }
      ?? scenes.first
    let root = activeScene?.windows.first(where: { $0.isKeyWindow })?.rootViewController
      ?? activeScene?.windows.first?.rootViewController
    var current = root
    while let presented = current?.presentedViewController {
      current = presented
    }
    return current
  }
}

private final class RNNuxStoreDelegate: NuxStoreDelegate, @unchecked Sendable {
  private let sessionId: String
  private weak var bridge: NuxStandaloneBridge?

  init(sessionId: String, bridge: NuxStandaloneBridge) {
    self.sessionId = sessionId
    self.bridge = bridge
  }

  func product(id: String) async throws -> NuxStoreProduct? {
    guard let bridge else { throw NuxStoreError.other("React Native bridge detached.") }
    return try await bridge.requestStoreProduct(sessionId: sessionId, productId: id)
  }

  func has(id: String) async throws -> Bool {
    guard let bridge else { throw NuxStoreError.other("React Native bridge detached.") }
    return try await bridge.requestStoreHas(sessionId: sessionId, productId: id)
  }

  func purchase(productId: String) async -> NuxStorePurchaseStatus {
    guard let bridge else { return .failed }
    return await bridge.requestStoreStatus(sessionId: sessionId, operation: "purchase", productId: productId)
  }

  func restore() async -> NuxStorePurchaseStatus {
    guard let bridge else { return .failed }
    return await bridge.requestStoreStatus(sessionId: sessionId, operation: "restore", productId: nil)
  }
}

private final class NuxRNInlineContainerView: UIView {
  private weak var childViewController: NuxViewController?

  init(frame: CGRect, childViewController: NuxViewController) {
    self.childViewController = childViewController
    super.init(frame: frame)
    backgroundColor = .clear
    let childView = childViewController.view!
    childView.frame = bounds
    childView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(childView)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil, let child = childViewController, child.parent == nil,
          let host = nearestViewController() else { return }
    host.addChild(child)
    child.didMove(toParent: host)
  }

  private func nearestViewController() -> UIViewController? {
    var responder: UIResponder? = next
    while let current = responder {
      if let vc = current as? UIViewController { return vc }
      responder = current.next
    }
    return window?.rootViewController
  }
}
