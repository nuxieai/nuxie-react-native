import Foundation
import Combine
#if DEBUG
@_spi(Testing) import Nuxie
#else
import Nuxie
#endif

private let bridgeContract = 4

@objc(NuxieBridge)
public final class NuxieBridge: NSObject {
  @objc public var emit: ((String) -> Void)? {
    didSet {
      if let token = standaloneEmitterToken {
        NuxStandaloneBridge.shared.unregisterEmitter(token)
        standaloneEmitterToken = nil
      }
      if let emitter = emit {
        standaloneEmitterToken = NuxStandaloneBridge.shared.registerEmitter(emitter)
      }
    }
  }
  private var standaloneEmitterToken: UUID?
  private var session: String?
  private var snapshotSubscription: AnyCancellable?
  private var previewSubscription: AnyCancellable?
  private var inactiveRefreshTask: Task<Void, Never>?
  private var lastInactiveSnapshot: FeatureInfo.Snapshot?
  private var exitStartedAtRevision: UInt64?
  private var cachedWebSessions: [String: WebSession] = [:]
  private var cachedWebSessionOrder: [String] = []
  private static weak var owner: NuxieBridge?
  private static var configurationKey: String?
  private lazy var purchases = NuxiePurchaseDelegateBridge { [weak self] name, payload in
    Task { @MainActor [weak self] in self?.send(name, payload) }
  }
  @MainActor private lazy var delegate = NuxieDelegateBridge { [weak self] name, payload in self?.send(name, payload) }

  @objc public func invalidate() {
    Task { @MainActor in
      if let token = self.standaloneEmitterToken {
        NuxStandaloneBridge.shared.unregisterEmitter(token)
        self.standaloneEmitterToken = nil
      }
      self.snapshotSubscription?.cancel()
      self.previewSubscription?.cancel()
      self.inactiveRefreshTask?.cancel()
      self.inactiveRefreshTask = nil
      self.lastInactiveSnapshot = nil
      self.exitStartedAtRevision = nil
      self.purchases.cancelPending()
      self.clearWebSessionCache()
      self.session = nil
      self.emit = nil
      if Self.owner === self {
        NuxieSDK.shared.delegate = nil
        Self.owner = nil
      }
    }
  }

  @MainActor private func send(_ name: String, _ payload: [String: Any]) {
    guard let session else { return }
    if let json = try? encode(["session": session, "name": name, "payload": payload]) { emit?(json) }
  }

  @MainActor private func snapshot(_ value: FeatureInfo.Snapshot) -> [String: Any] {
    ["identityGeneration": String(value.identityGeneration), "revision": String(value.revision),
     "state": String(describing: value.state), "all": value.all.mapValues(featureAccessDictionary)]
  }

  private static let standaloneMethods: Set<String> = [
    "nuxPreload",
    "nuxPresent",
    "nuxRegisterInlineSession",
    "nuxUpdateResources",
    "nuxSetColorScheme",
    "nuxUpdateHandlers",
    "nuxDismiss",
    "nuxDisposeView",
    "completeNuxExternCall",
    "completeNuxStoreProduct",
    "completeNuxStoreHas",
    "completeNuxStoreStatus",
  ]

  @objc public func invoke(_ method: String, arguments: [String: Any],
    resolve: @escaping (Any?) -> Void, reject: @escaping (String, String, NSError?) -> Void) {
    Task { @MainActor in
      do {
        if Self.standaloneMethods.contains(method) {
          switch method {
          case "nuxPreload":
            try await NuxStandaloneBridge.shared.preload(sourceJson: try required(arguments, "sourceJson"))
            resolve(nil)
          case "nuxPresent":
            try NuxStandaloneBridge.shared.present(
              startPayloadJson: try required(arguments, "startPayloadJson"),
              emitterToken: self.standaloneEmitterToken
            )
            resolve(nil)
          case "nuxRegisterInlineSession":
            NuxStandaloneBridge.shared.registerInlineSession(
              sessionId: try required(arguments, "sessionId"),
              emitterToken: self.standaloneEmitterToken
            )
            resolve(nil)
          case "nuxUpdateResources":
            try NuxStandaloneBridge.shared.updateResources(
              sessionId: try required(arguments, "sessionId"),
              resourcesJson: try required(arguments, "resourcesJson")
            )
            resolve(nil)
          case "nuxSetColorScheme":
            try NuxStandaloneBridge.shared.setColorScheme(
              sessionId: try required(arguments, "sessionId"),
              colorScheme: try required(arguments, "colorScheme")
            )
            resolve(nil)
          case "nuxUpdateHandlers":
            try NuxStandaloneBridge.shared.updateHandlers(
              sessionId: try required(arguments, "sessionId"),
              handlersJson: try required(arguments, "handlersJson")
            )
            resolve(nil)
          case "nuxDismiss":
            let reason = arguments["reason"] as? String
            await NuxStandaloneBridge.shared.dismiss(sessionId: try required(arguments, "sessionId"), reason: reason)
            resolve(nil)
          case "nuxDisposeView":
            NuxStandaloneBridge.shared.disposeView(sessionId: try required(arguments, "sessionId"))
            resolve(nil)
          case "completeNuxExternCall":
            NuxStandaloneBridge.shared.completeExternCall(
              requestId: try required(arguments, "requestId"),
              resultJson: try required(arguments, "resultJson")
            )
            resolve(nil)
          case "completeNuxStoreProduct":
            NuxStandaloneBridge.shared.completeStoreProduct(
              requestId: try required(arguments, "requestId"),
              responseJson: try required(arguments, "responseJson")
            )
            resolve(nil)
          case "completeNuxStoreHas":
            NuxStandaloneBridge.shared.completeStoreHas(
              requestId: try required(arguments, "requestId"),
              responseJson: try required(arguments, "responseJson")
            )
            resolve(nil)
          case "completeNuxStoreStatus":
            NuxStandaloneBridge.shared.completeStoreStatus(
              requestId: try required(arguments, "requestId"),
              status: try required(arguments, "status")
            )
            resolve(nil)
          default:
            throw failure("invalidMethod", "Unsupported standalone bridge method")
          }
          return
        }
        if method != "configure" && method != "canHandleWebClaimUrl" && method != "canHandlePreviewUrl" {
          guard Self.owner === self, let session = self.session, arguments["session"] as? String == session else {
            throw failure("sessionExpired", "Configure Nuxie in this JavaScript runtime before calling its API")
          }
        }
        let sdk = NuxieSDK.shared
        switch method {
        case "configure":
          let input = try object(arguments["configuration"])
          guard try optionalInt(input["contract"]) == bridgeContract else {
            throw failure("incompatibleBridge", "Rebuild the app with the matching Nuxie native module")
          }
          let session = try required(input, "session")
          let apiKey = try required(input, "apiKey")
          var keyInput = input; keyInput.removeValue(forKey: "session")
          let key = try encode(keyInput)
          if let owner = Self.owner, owner !== self { throw failure("engineAlreadyAttached", "Another runtime owns Nuxie") }
          if let previous = Self.configurationKey, previous != key { throw failure("alreadyConfigured", "Shutdown before changing Nuxie configuration") }
          if sdk.isSetup && Self.configurationKey == nil { throw failure("alreadyConfigured", "Nuxie was configured outside React Native") }
          Self.owner = self
          self.session = session
          self.purchases.cancelPending()
          self.snapshotSubscription?.cancel()
          self.previewSubscription?.cancel()
          self.inactiveRefreshTask?.cancel()
          self.inactiveRefreshTask = nil
          self.lastInactiveSnapshot = nil
          self.exitStartedAtRevision = nil
          self.clearWebSessionCache()
          let config = NuxieConfiguration(apiKey: apiKey)
          config.environment = input["environment"] as? String == "development" ? .development : .production
          switch input["logLevel"] as? String {
          case "verbose": config.logLevel = .verbose
          case "debug": config.logLevel = .debug
          case "info": config.logLevel = .info
          case "error": config.logLevel = .error
          case "none": config.logLevel = .none
          default: config.logLevel = .warning
          }
          if let experiencesEnabled = try optionalBool(input["experiencesEnabled"]) {
            config.experiencesEnabled = experiencesEnabled
          }
          if let redactSensitiveData = try optionalBool(input["redactSensitiveData"]) {
            config.redactSensitiveData = redactSensitiveData
          }
          if let testStoreEnabled = try optionalBool(input["testStoreEnabled"]) {
            config.testStoreEnabled = testStoreEnabled
          }
          switch input["previewMode"] as? String {
          case "enabled": config.previewMode = .enabled
          case "disabled": config.previewMode = .disabled
          default: config.previewMode = .automatic
          }
          if let previewOverlayEnabled = try optionalBool(input["previewOverlayEnabled"]) {
            config.showPreviewOverlay = previewOverlayEnabled
          }
          config.purchaseHandlingMode = input["purchaseHandlingMode"] as? String == "observer" ? .observer : .full
          config.purchaseDelegate = (try optionalBool(input["externalBilling"]) ?? false) ? self.purchases : nil
#if DEBUG
          if let endpoint = ProcessInfo.processInfo.environment["NUXIE_RN_API_ENDPOINT"], let url = URL(string: endpoint) {
            config.testingOverrides.apiEndpoint = url
          }
#endif
          sdk.delegate = self.delegate
          if sdk.isSetup { sdk.setPurchaseDelegate(config.purchaseDelegate) }
          else { try sdk.setup(with: config) }
          Self.configurationKey = key
          if case .inactive = sdk.preview.state, sdk.features.snapshot.state != .unknown {
            self.lastInactiveSnapshot = sdk.features.snapshot
          }
          let emitSnapshot: (FeatureInfo.Snapshot) -> Void = { [weak self] value in
            guard let self, self.session == session else { return }
            self.send("features", self.snapshot(value))
          }
          var lastPreviewRuntimeKey: String?
          var endedAtSnapshotRevision: UInt64?
          self.previewSubscription = sdk.preview.$state.sink { [weak self] value in
            guard let self, self.session == session else { return }
            self.inactiveRefreshTask?.cancel()
            self.inactiveRefreshTask = nil
            let previousKey = lastPreviewRuntimeKey
            let nextRuntimeKey = previewRuntimeTransitionKey(value)
            let runtimeChanged = previousKey != nil && previousKey != nextRuntimeKey
            if runtimeChanged {
              self.clearWebSessionCache()
            }
            lastPreviewRuntimeKey = nextRuntimeKey
            var restoredInactiveSnapshot: FeatureInfo.Snapshot?
            var needsInactiveFallback = false
            switch value {
            case .ended:
              endedAtSnapshotRevision = sdk.features.snapshot.revision
              self.exitStartedAtRevision = nil
            case .active:
              endedAtSnapshotRevision = nil
              self.exitStartedAtRevision = nil
            case .inactive:
              let priorEndedRevision = endedAtSnapshotRevision
              endedAtSnapshotRevision = nil
              let priorExitRevision = self.exitStartedAtRevision
              self.exitStartedAtRevision = nil
              if runtimeChanged {
                let currentSnapshot = sdk.features.snapshot
                let guaranteedFreshProduction =
                  (priorEndedRevision != nil && currentSnapshot.revision > priorEndedRevision!) ||
                  (priorExitRevision != nil && currentSnapshot.revision > priorExitRevision!)
                if guaranteedFreshProduction {
                  self.lastInactiveSnapshot = currentSnapshot.state == .unknown ? nil : currentSnapshot
                  restoredInactiveSnapshot = currentSnapshot
                } else if let savedProduction = self.lastInactiveSnapshot {
                  restoredInactiveSnapshot = FeatureInfo.Snapshot(
                    all: savedProduction.all,
                    state: savedProduction.state,
                    identityGeneration: savedProduction.identityGeneration,
                    revision: currentSnapshot.revision
                  )
                } else {
                  needsInactiveFallback = true
                }
              }
            }
            var payload = previewSessionStateDictionary(value)
            payload["isIdentified"] = sdk.isIdentified
            payload["distinctId"] = sdk.getDistinctId()
            payload["identityGeneration"] = String((restoredInactiveSnapshot ?? sdk.features.snapshot).identityGeneration)
            self.send("previewSessionState", payload)
            if let restoredInactiveSnapshot {
              emitSnapshot(restoredInactiveSnapshot)
            } else if needsInactiveFallback {
              let baselineRevision = sdk.features.snapshot.revision
              self.inactiveRefreshTask = Task { @MainActor [weak self] in
                guard let self, !Task.isCancelled, self.session == session else { return }
                guard case .inactive = sdk.preview.state else { return }
                if let refreshed = try? await sdk.refreshFeatures() {
                  guard !Task.isCancelled, self.session == session else { return }
                  guard case .inactive = sdk.preview.state else { return }
                  let latest = sdk.features.snapshot
                  if latest.revision == baselineRevision {
                    let restored = FeatureInfo.Snapshot(
                      all: refreshed,
                      state: .ready,
                      identityGeneration: latest.identityGeneration,
                      revision: latest.revision
                    )
                    self.lastInactiveSnapshot = restored
                    emitSnapshot(restored)
                  }
                  return
                }
                guard !Task.isCancelled, self.session == session else { return }
                guard case .inactive = sdk.preview.state else { return }
                let latest = sdk.features.snapshot
                guard latest.revision == baselineRevision, latest.state == .ready else { return }
                if latest.all.isEmpty {
                  self.lastInactiveSnapshot = latest
                  emitSnapshot(latest)
                  return
                }
                var verified: [String: FeatureAccess] = [:]
                for key in latest.all.keys {
                  guard let access = try? await sdk.hasFeature(key, requiredBalance: 1, refresh: false) else {
                    return
                  }
                  guard !Task.isCancelled, self.session == session else { return }
                  guard case .inactive = sdk.preview.state else { return }
                  verified[key] = access
                }
                let postVerify = sdk.features.snapshot
                if postVerify.revision == baselineRevision {
                  let restored = FeatureInfo.Snapshot(
                    all: verified,
                    state: .ready,
                    identityGeneration: postVerify.identityGeneration,
                    revision: postVerify.revision
                  )
                  self.lastInactiveSnapshot = restored
                  emitSnapshot(restored)
                }
              }
            }
          }
          self.snapshotSubscription = sdk.features.$snapshot.sink { [weak self] value in
            guard let self, self.session == session else { return }
            if case .ended = sdk.preview.state { return }
            if case .inactive = sdk.preview.state, value.state != .unknown {
              self.lastInactiveSnapshot = value
            }
            emitSnapshot(value)
          }
          resolve(try encode(["contract": bridgeContract, "session": session, "nativeVersion": sdk.version,
            "isIdentified": sdk.isIdentified, "distinctId": sdk.getDistinctId(),
            "snapshot": self.snapshot(sdk.features.snapshot),
            "previewState": previewSessionStateDictionary(sdk.preview.state)]))
        case "shutdown":
          self.snapshotSubscription?.cancel()
          self.previewSubscription?.cancel()
          self.inactiveRefreshTask?.cancel()
          self.inactiveRefreshTask = nil
          self.lastInactiveSnapshot = nil
          self.exitStartedAtRevision = nil
          self.purchases.cancelPending()
          self.clearWebSessionCache()
          await sdk.shutdown()
          sdk.delegate = nil
          self.session = nil; Self.owner = nil; Self.configurationKey = nil
          resolve(nil)
        case "identify":
          let customerId = try required(arguments, "customerId")
          let normalizedCustomerId = customerId.trimmingCharacters(in: .whitespacesAndNewlines)
          if !sdk.isIdentified || sdk.getDistinctId() != normalizedCustomerId {
            self.clearWebSessionCache()
            if case .inactive = sdk.preview.state {
              self.lastInactiveSnapshot = nil
            }
          }
          let options = try object(arguments["properties"])
          sdk.identify(customerId, userProperties: options["properties"] as? [String: Any],
            userPropertiesSetOnce: options["propertiesSetOnce"] as? [String: Any])
          resolve(nil)
        case "reset":
          self.clearWebSessionCache()
          if case .inactive = sdk.preview.state {
            self.lastInactiveSnapshot = nil
          }
          await sdk.reset()
          resolve(nil)
        case "getIdentity":
          resolve(try encode(["distinctId": sdk.getDistinctId(), "anonymousId": sdk.getAnonymousId(), "isIdentified": sdk.isIdentified]))
        case "trigger":
          sdk.trigger(try required(arguments, "event"), properties: try object(arguments["properties"]))
          resolve(nil)
        case "dismiss":
          await sdk.dismiss()
          resolve(nil)
        case "navigate":
          let rawUrl = try required(arguments, "url")
          guard let url = URL(string: rawUrl) else {
            resolve(false)
            return
          }
          resolve(sdk.navigate(to: url))
        case "canHandleWebClaimUrl":
          guard let rawUrl = arguments["url"] as? String,
                !rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                let url = URL(string: rawUrl) else {
            resolve(false)
            return
          }
          let options = try object(arguments["options"])
          let param = try optionalString(options["claimQueryParameter"])
          resolve(sdk.canHandleWebClaimURL(url, claimQueryParameter: param))
        case "canHandlePreviewUrl":
          guard let rawUrl = arguments["url"] as? String,
                !rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                let url = URL(string: rawUrl) else {
            resolve(false)
            return
          }
          resolve(sdk.canHandlePreviewURL(url))
        case "handleDeepLink":
          let rawUrl = try required(arguments, "url")
          let options = try object(arguments["options"])
          let param = try optionalString(options["claimQueryParameter"])
          guard let url = URL(string: rawUrl) else {
            resolve(try encode(["result": NSNull()]))
            return
          }
          let result = try await sdk.handleDeepLink(url, claimQueryParameter: param)
          resolve(try encode(["result": nuxieNullable(result.map(deepLinkResultDictionary))]))
        case "handleIntent":
          _ = try object(arguments["options"])
          resolve(try encode(["result": NSNull()]))
        case "startPreviewSession":
          let token = try required(arguments, "token")
          let options = try object(arguments["options"])
          let deviceName = try optionalString(options["deviceName"])
          let info = try await sdk.startPreviewSession(token: token, deviceName: deviceName)
          resolve(try encode(previewSessionDictionary(info)))
        case "resetPreviewSession":
          let options = try object(arguments["options"])
          let resetClock = try optionalBool(options["resetClock"]) ?? true
          let info = try await sdk.resetPreviewSession(resetClock: resetClock)
          resolve(try encode(previewSessionDictionary(info)))
        case "exitPreviewSession":
          self.exitStartedAtRevision = sdk.features.snapshot.revision
          defer { self.exitStartedAtRevision = nil }
          await sdk.exitPreviewSession()
          resolve(nil)
        case "redeemWebClaimUrl":
          let rawUrl = try required(arguments, "url")
          let options = try object(arguments["options"])
          let param = try optionalString(options["claimQueryParameter"])
          guard let url = URL(string: rawUrl) else {
            throw WebFunnelError(
              code: "invalid_url",
              message: "URL does not carry a valid web claim token.",
              isRetryable: false
            )
          }
          let result = try await sdk.redeemWebClaim(url: url, claimQueryParameter: param)
          resolve(try encode(webClaimRedemptionDictionary(result)))
        case "redeemWebClaimToken":
          let token = try required(arguments, "token")
          let result = try await sdk.redeemWebClaim(token: token)
          resolve(try encode(webClaimRedemptionDictionary(result)))
        case "prepareWebSession":
          let request = try parseWebSessionRequest(try object(arguments["request"]))
          let prepared = try await sdk.prepareWebSession(request)
          self.cacheWebSession(prepared)
          resolve(try encode(webSessionDictionary(prepared)))
        case "openPreparedWebSession":
          let input = try object(arguments["webSession"])
          let resolved = try self.resolveWebSession(input)
          try await sdk.openWebSession(resolved)
          resolve(nil)
        case "openWebSession":
          let request = try parseWebSessionRequest(try object(arguments["request"]))
          let opened = try await sdk.openWebSession(request)
          self.cacheWebSession(opened)
          resolve(try encode(webSessionDictionary(opened)))
        case "getWebSessionStatus":
          let sessionId = try required(arguments, "sessionId")
          let status = try await sdk.getWebSessionStatus(sessionId: sessionId)
          resolve(try encode(webSessionStatusDictionary(status)))
        case "reconcilePendingWebSession":
          await sdk.reconcilePendingWebSession()
          resolve(nil)
        case "hasFeature":
          let options = try object(arguments["options"])
          let requiredBalance = try optionalInt(options["requiredBalance"]) ?? 1
          let refresh = try optionalBool(options["refresh"]) ?? false
          let access = try await sdk.hasFeature(try required(arguments, "featureId"),
            requiredBalance: requiredBalance, refresh: refresh)
          resolve(try encode(featureAccessDictionary(access)))
        case "spendFeature":
          let options = try object(arguments["options"])
          let featureId = try required(arguments, "featureId")
          let amount = try optionalInt(options["amount"]) ?? 1
          let result: SpendResult
          if let rawOperation = options["operation"], !(rawOperation is NSNull) {
            guard let operation = rawOperation as? String, !operation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
              throw failure("invalidArgument", "Missing or empty operation")
            }
            result = try await sdk.spendFeature(featureId, amount: amount, operation: operation)
          } else {
            result = try await sdk.spendFeature(featureId, amount: amount)
          }
          resolve(try encode([
            "featureId": result.featureId,
            "operation": result.operation,
            "amount": result.amount,
            "spent": result.spent,
            "reason": nuxieNullable(result.reason),
            "balance": result.balance,
            "unlimited": result.unlimited,
          ]))
        case "refreshFeatures":
          let all = try await sdk.refreshFeatures()
          resolve(try encode(all.mapValues(featureAccessDictionary)))
        case "restorePurchases":
          let result = await sdk.restorePurchases()
          switch result {
          case .restored: resolve(try encode(["type": "restored"]))
          case .noPurchases: resolve(try encode(["type": "noPurchases"]))
          case .failed: resolve(try encode(["type": "failed", "message": "Restore failed"]))
          }
        case "completePurchase":
          self.purchases.completePurchase(requestId: try required(arguments, "requestId"), payload: try object(arguments["result"]))
          resolve(nil)
        case "completeRestore":
          self.purchases.completeRestore(requestId: try required(arguments, "requestId"), payload: try object(arguments["result"]))
          resolve(nil)
        default: throw failure("invalidMethod", "Unsupported bridge method")
        }
      } catch {
        if method == "configure", !NuxieSDK.shared.isSetup {
          self.snapshotSubscription?.cancel(); self.previewSubscription?.cancel()
          self.inactiveRefreshTask?.cancel(); self.inactiveRefreshTask = nil
          self.purchases.cancelPending()
          self.session = nil
          if Self.owner === self { Self.owner = nil; NuxieSDK.shared.delegate = nil }
        }
        if let previewError = error as? PreviewSessionError {
          let code = previewSessionErrorCode(previewError)
          let message = previewError.errorDescription ?? "Preview session operation failed"
          let nsError = NSError(
            domain: "ai.nuxie.preview",
            code: 1,
            userInfo: ["code": code, NSLocalizedDescriptionKey: message]
          )
          reject(code, message, nsError)
          return
        }
        if let webError = error as? WebFunnelError {
          var userInfo: [String: Any] = [
            "isWebFunnelError": true,
            "code": webError.code,
            "message": webError.message,
            "isRetryable": webError.isRetryable,
            NSLocalizedDescriptionKey: webError.message,
          ]
          if let statusCode = webError.statusCode {
            userInfo["statusCode"] = statusCode
          }
          if let manageURL = webError.manageURL {
            userInfo["manageUrl"] = manageURL.absoluteString
          }
          if let retryAfter = webError.retryAfter {
            let ms = (retryAfter * 1_000).rounded()
            if ms.isFinite && ms >= 0 && ms < Double(Int64.max) {
              userInfo["retryAfterMs"] = Int64(ms)
            }
          }
          let nsError = NSError(domain: "ai.nuxie.webfunnel", code: webError.statusCode ?? 1, userInfo: userInfo)
          reject(webError.code, webError.message, nsError)
          return
        }
        let nsError = error as NSError
        if let code = nsError.userInfo["code"] as? String {
          reject(code, nsError.localizedDescription, nsError)
        } else {
          let (nuxCode, nuxMessage) = NuxStandaloneBridge.errorCodeAndMessage(error)
          reject(nuxCode == "nuxError" ? "nativeError" : nuxCode, nuxMessage, nsError)
        }
      }
    }
  }

  @MainActor private func cacheWebSession(_ session: WebSession) {
    if cachedWebSessions[session.sessionId] == nil {
      cachedWebSessionOrder.append(session.sessionId)
    }
    cachedWebSessions[session.sessionId] = session
    while cachedWebSessionOrder.count > 64 {
      let oldest = cachedWebSessionOrder.removeFirst()
      cachedWebSessions.removeValue(forKey: oldest)
    }
  }

  @MainActor private func clearWebSessionCache() {
    cachedWebSessions.removeAll()
    cachedWebSessionOrder.removeAll()
  }

  @MainActor private func resolveWebSession(_ input: [String: Any]) throws -> WebSession {
    let sessionId = try required(input, "sessionId")
    let rawUrl = try required(input, "sessionUrl")
    guard let sessionUrl = URL(string: rawUrl) else {
      throw failure("invalidArgument", "Invalid sessionUrl")
    }
    guard let expiresAtMs = try optionalInt64(input["expiresAtMs"]) else {
      throw failure("invalidArgument", "Missing or invalid expiresAtMs")
    }
    let precreatedStripeSessionId = try optionalString(input["precreatedStripeSessionId"])
    if let cached = cachedWebSessions[sessionId],
       cached.sessionUrl.absoluteString == sessionUrl.absoluteString,
       Int64((cached.expiresAt.timeIntervalSince1970 * 1_000).rounded()) == expiresAtMs,
       cached.precreatedStripeSessionId == precreatedStripeSessionId {
      return cached
    }
    throw WebFunnelError(
      code: "web_session_identity_mismatch",
      message: "Web session is no longer active or belongs to a different account; prepare a fresh session.",
      isRetryable: false
    )
  }
}

private func failure(_ code: String, _ message: String) -> NSError {
  NSError(domain: "ai.nuxie.reactnative", code: 1, userInfo: ["code": code, NSLocalizedDescriptionKey: message])
}
private func required(_ object: [String: Any], _ key: String) throws -> String {
  guard let value = object[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
    throw failure("invalidArgument", "Missing or empty \(key)")
  }
  return value
}
private func optionalBool(_ raw: Any?) throws -> Bool? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
    throw failure("invalidArgument", "Expected a boolean")
  }
  return number.boolValue
}
private func optionalInt(_ raw: Any?) throws -> Int? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
    throw failure("invalidArgument", "Expected an integer")
  }
  let candidate = number.intValue
  guard NSNumber(value: candidate) == number else {
    throw failure("invalidArgument", "Expected an exact integer")
  }
  return candidate
}
private func object(_ raw: Any?) throws -> [String: Any] {
  guard let raw = raw as? String, let data = raw.data(using: .utf8),
    let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw failure("invalidArgument", "Expected a JSON object")
  }
  return value
}
private func encode(_ value: [String: Any]) throws -> String {
  String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
}
private func optionalString(_ raw: Any?) throws -> String? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let value = raw as? String else {
    throw failure("invalidArgument", "Expected a string")
  }
  let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}
private func optionalInt64(_ raw: Any?) throws -> Int64? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
    throw failure("invalidArgument", "Expected an integer")
  }
  return number.int64Value
}
private func parseWebJSONValue(_ raw: Any, field: String) throws -> WebJSONValue {
  if raw is NSNull {
    return .null
  }
  if let str = raw as? String {
    return .string(str)
  }
  if let num = raw as? NSNumber {
    if CFGetTypeID(num) == CFBooleanGetTypeID() {
      return .bool(num.boolValue)
    }
    let dbl = num.doubleValue
    if !dbl.isFinite {
      throw failure("invalidArgument", "\(field) must be finite")
    }
    let signed = num.int64Value
    if !CFNumberIsFloatType(num), NSNumber(value: signed).compare(num) == .orderedSame,
       let intVal = Int(exactly: signed) {
      return .int(intVal)
    }
    if floor(dbl) == dbl, dbl >= -9_007_199_254_740_991.0, dbl <= 9_007_199_254_740_991.0,
       let intVal = Int(exactly: Int64(dbl)) {
      return .int(intVal)
    }
    return .double(dbl)
  }
  if let arr = raw as? [Any] {
    return .array(try arr.enumerated().map { idx, item in
      try parseWebJSONValue(item, field: "\(field)[\(idx)]")
    })
  }
  if let dict = raw as? [String: Any] {
    var mapped: [String: WebJSONValue] = [:]
    mapped.reserveCapacity(dict.count)
    for (key, item) in dict {
      mapped[key] = try parseWebJSONValue(item, field: "\(field).\(key)")
    }
    return .object(mapped)
  }
  throw failure("invalidArgument", "\(field) must be a JSON value")
}
private func parseWebSessionRequest(_ input: [String: Any]) throws -> WebSessionRequest {
  let authoredExperienceId = try optionalString(input["authoredExperienceId"])
  let experienceId = try optionalString(input["experienceId"])
  let experienceVersionId = try optionalString(input["experienceVersionId"])
  let targetRoute = try optionalString(input["targetRoute"])
  let productId = try optionalString(input["productId"])
  let locale = try optionalString(input["locale"])
  let customerEmail = try optionalString(input["customerEmail"])
  let targetQuery: String?
  if let rawQuery = input["targetQuery"], !(rawQuery is NSNull) {
    guard let q = rawQuery as? String else {
      throw failure("invalidArgument", "targetQuery must be a string")
    }
    targetQuery = q.isEmpty ? nil : q
  } else {
    targetQuery = nil
  }
  var targetParams: [String: String]?
  if let rawParams = input["targetParams"], !(rawParams is NSNull) {
    guard let map = rawParams as? [String: Any] else {
      throw failure("invalidArgument", "targetParams must be an object")
    }
    var parsed: [String: String] = [:]
    for (key, item) in map {
      guard let str = item as? String else {
        throw failure("invalidArgument", "targetParams.\(key) must be a string")
      }
      parsed[key] = str
    }
    targetParams = parsed
  }
  var persistedState: [String: WebJSONValue]?
  if let rawState = input["persistedState"], !(rawState is NSNull) {
    guard let map = rawState as? [String: Any] else {
      throw failure("invalidArgument", "persistedState must be an object")
    }
    var parsed: [String: WebJSONValue] = [:]
    for (key, item) in map {
      parsed[key] = try parseWebJSONValue(item, field: "persistedState.\(key)")
    }
    persistedState = parsed
  }
  return WebSessionRequest(
    authoredExperienceId: authoredExperienceId,
    experienceId: experienceId,
    experienceVersionId: experienceVersionId,
    targetRoute: targetRoute,
    targetParams: targetParams,
    targetQuery: targetQuery,
    persistedState: persistedState,
    productId: productId,
    locale: locale,
    customerEmail: customerEmail
  )
}
