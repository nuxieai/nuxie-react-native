import Foundation
import Combine
#if DEBUG
@_spi(Testing) import Nuxie
#else
import Nuxie
#endif

private let bridgeContract = 3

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
  private var cachedBreakoutSessions: [String: WebBreakoutSession] = [:]
  private var cachedBreakoutOrder: [String] = []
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
      self.purchases.cancelPending()
      self.clearBreakoutCache()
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
        if method != "configure" && method != "canHandleWebClaimUrl" {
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
          self.clearBreakoutCache()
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
          config.webCheckoutRouting = input["webCheckoutRouting"] as? String == "prefer_web_breakout"
            ? .preferWebBreakout
            : .experienceControlled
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
          self.snapshotSubscription = sdk.features.$snapshot.sink { [weak self] value in
            guard let self else { return }
            self.send("features", self.snapshot(value))
          }
          resolve(try encode(["contract": bridgeContract, "session": session, "nativeVersion": sdk.version,
            "isIdentified": sdk.isIdentified, "distinctId": sdk.getDistinctId(),
            "snapshot": self.snapshot(sdk.features.snapshot)]))
        case "shutdown":
          self.snapshotSubscription?.cancel()
          self.purchases.cancelPending()
          self.clearBreakoutCache()
          await sdk.shutdown()
          sdk.delegate = nil
          self.session = nil; Self.owner = nil; Self.configurationKey = nil
          resolve(nil)
        case "identify":
          let customerId = try required(arguments, "customerId")
          let normalizedCustomerId = customerId.trimmingCharacters(in: .whitespacesAndNewlines)
          if !sdk.isIdentified || sdk.getDistinctId() != normalizedCustomerId {
            self.clearBreakoutCache()
          }
          let options = try object(arguments["properties"])
          sdk.identify(customerId, userProperties: options["properties"] as? [String: Any],
            userPropertiesSetOnce: options["propertiesSetOnce"] as? [String: Any])
          resolve(nil)
        case "reset":
          self.clearBreakoutCache()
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
        case "handleDeepLink":
          let rawUrl = try required(arguments, "url")
          let options = try object(arguments["options"])
          let param = try optionalString(options["claimQueryParameter"])
          guard let url = URL(string: rawUrl) else {
            resolve(try encode(["result": NSNull()]))
            return
          }
          let result = try await sdk.handleDeepLink(url, claimQueryParameter: param)
          resolve(try encode(["result": nuxieNullable(result.map(webClaimRedemptionDictionary))]))
        case "handleIntent":
          _ = try object(arguments["options"])
          resolve(try encode(["result": NSNull()]))
        case "redeemWebClaim":
          let token = try required(arguments, "token")
          let result = try await sdk.redeemWebClaim(token: token)
          resolve(try encode(webClaimRedemptionDictionary(result)))
        case "prepareWebBreakout":
          let request = try parseBreakoutRequest(try object(arguments["request"]))
          let prepared = try await sdk.prepareWebBreakout(request)
          self.cacheBreakoutSession(prepared)
          resolve(try encode(webBreakoutSessionDictionary(prepared)))
        case "openWebBreakout":
          let input = try object(arguments["breakoutSession"])
          let resolved = try self.resolveBreakoutSession(input)
          try await sdk.openWebBreakout(resolved)
          resolve(nil)
        case "startWebBreakout":
          let request = try parseBreakoutRequest(try object(arguments["request"]))
          let started = try await sdk.startWebBreakout(request)
          self.cacheBreakoutSession(started)
          resolve(try encode(webBreakoutSessionDictionary(started)))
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
          self.snapshotSubscription?.cancel(); self.purchases.cancelPending()
          self.session = nil
          if Self.owner === self { Self.owner = nil; NuxieSDK.shared.delegate = nil }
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

  @MainActor private func cacheBreakoutSession(_ session: WebBreakoutSession) {
    if cachedBreakoutSessions[session.breakoutId] == nil {
      cachedBreakoutOrder.append(session.breakoutId)
    }
    cachedBreakoutSessions[session.breakoutId] = session
    while cachedBreakoutOrder.count > 64 {
      let oldest = cachedBreakoutOrder.removeFirst()
      cachedBreakoutSessions.removeValue(forKey: oldest)
    }
  }

  @MainActor private func clearBreakoutCache() {
    cachedBreakoutSessions.removeAll()
    cachedBreakoutOrder.removeAll()
  }

  @MainActor private func resolveBreakoutSession(_ input: [String: Any]) throws -> WebBreakoutSession {
    let breakoutId = try required(input, "breakoutId")
    let rawUrl = try required(input, "entryUrl")
    guard let entryURL = URL(string: rawUrl) else {
      throw failure("invalidArgument", "Invalid entryUrl")
    }
    guard let expiresAtMs = try optionalInt64(input["expiresAtMs"]) else {
      throw failure("invalidArgument", "Missing or invalid expiresAtMs")
    }
    if let cached = cachedBreakoutSessions[breakoutId],
       cached.entryURL.absoluteString == entryURL.absoluteString,
       Int64((cached.expiresAt.timeIntervalSince1970 * 1_000).rounded()) == expiresAtMs {
      return cached
    }
    throw WebFunnelError(
      code: "breakout_identity_mismatch",
      message: "Breakout checkout session is no longer active or belongs to a different account; prepare a fresh session.",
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
private func parseBreakoutRequest(_ input: [String: Any]) throws -> WebBreakoutRequest {
  let experienceId = try required(input, "experienceId")
  let productId = try required(input, "productId")
  let variantId = try optionalString(input["variantId"])
  let locale = try optionalString(input["locale"])
  let customerEmail = try optionalString(input["customerEmail"])
  var screenState: [String: AppActionValue] = [:]
  if let rawState = input["screenState"], !(rawState is NSNull) {
    guard let map = rawState as? [String: Any] else {
      throw failure("invalidArgument", "screenState must be an object")
    }
    for (key, item) in map {
      if let str = item as? String {
        screenState[key] = .string(str)
      } else if let num = item as? NSNumber {
        if CFGetTypeID(num) == CFBooleanGetTypeID() {
          screenState[key] = .bool(num.boolValue)
        } else {
          let dbl = num.doubleValue
          if !dbl.isFinite { throw failure("invalidArgument", "screenState.\(key) must be finite") }
          let signed = num.int64Value
          if !CFNumberIsFloatType(num), NSNumber(value: signed).compare(num) == .orderedSame {
            screenState[key] = .int(Int(signed))
          } else if floor(dbl) == dbl, dbl >= -9_007_199_254_740_991.0, dbl <= 9_007_199_254_740_991.0 {
            screenState[key] = .int(Int(dbl))
          } else {
            screenState[key] = .double(dbl)
          }
        }
      } else {
        throw failure("invalidArgument", "screenState.\(key) must be a scalar value")
      }
    }
  }
  return WebBreakoutRequest(
    experienceId: experienceId,
    productId: productId,
    variantId: variantId,
    locale: locale,
    screenState: screenState,
    customerEmail: customerEmail
  )
}
