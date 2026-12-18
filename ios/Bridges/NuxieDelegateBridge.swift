import Foundation

func nuxieNullable(_ value: Any?) -> Any {
  value ?? NSNull()
}

#if canImport(Nuxie)
import Nuxie

@MainActor
final class NuxieDelegateBridge: NuxieDelegate {
  private let emit: (String, [String: Any]) -> Void

  init(emit: @escaping (String, [String: Any]) -> Void) {
    self.emit = emit
  }

  func featureAccessDidChange(_ featureId: String, from oldValue: FeatureAccess?, to newValue: FeatureAccess) {
    emit(
      "featureChange",
      [
        "featureId": featureId,
        "oldValue": nuxieNullable(oldValue.map(featureAccessDictionary)),
        "newValue": featureAccessDictionary(newValue),
      ]
    )
  }

  func nuxie(_ sdk: NuxieSDK, didRequestAppAction action: AppAction) {
    emit(
      "appAction",
      [
        "name": action.name,
        "payload": nuxieNullable(action.payload?.mapValues(appActionValue)),
        "experience": [
          "experienceId": action.experience.experienceId,
          "experienceVersion": nuxieNullable(action.experience.experienceVersion),
        ],
      ]
    )
  }

  func nuxie(_ sdk: NuxieSDK, didRedeemWebClaim result: WebClaimRedemptionResult) {
    var payload = webClaimRedemptionDictionary(result)
    payload["identityGeneration"] = String(sdk.features.snapshot.identityGeneration)
    emit("webClaimRedeemed", payload)
  }

  func nuxie(_ sdk: NuxieSDK, didFailWebClaim error: WebFunnelError) {
    var payload = webFunnelErrorDictionary(error)
    payload["identityGeneration"] = String(sdk.features.snapshot.identityGeneration)
    emit("webClaimFailed", payload)
  }
}

func featureAccessDictionary(_ access: FeatureAccess) -> [String: Any] {
  [
    "featureId": access.featureId,
    "allowed": access.allowed,
    "isMetered": access.isMetered,
    "unlimited": access.unlimited,
    "balance": nuxieNullable(access.balance),
    "endsAtMs": nuxieNullable(access.ends.map { Int64(($0.timeIntervalSince1970 * 1_000).rounded()) }),
    "staleAtMs": nuxieNullable(access.staleAt.map { Int64(($0.timeIntervalSince1970 * 1_000).rounded()) }),
  ]
}

func webClaimRedemptionDictionary(_ result: WebClaimRedemptionResult) -> [String: Any] {
  let features = result.features.mapValues { access -> [String: Any] in
    [
      "active": access.active,
      "unlimited": access.unlimited,
      "balance": nuxieNullable(access.balance),
      "endsAtMs": nuxieNullable(access.endsAt.map { Int64(($0.timeIntervalSince1970 * 1_000).rounded()) }),
    ]
  }
  let webContext: [String: Any]? = result.webContext.map { ctx in
    [
      "experienceId": nuxieNullable(ctx.experienceId),
      "productId": nuxieNullable(ctx.productId),
      "returnScreen": nuxieNullable(ctx.returnScreen),
      "quizAnswers": ctx.quizAnswers.mapValues(appActionValue),
      "attribution": ctx.attribution,
      "values": ctx.values.mapValues(appActionValue),
    ]
  }
  return [
    "status": result.status,
    "outcome": result.outcome,
    "kind": result.kind,
    "isWebSessionReturn": result.isWebSessionReturn,
    "personId": nuxieNullable(result.personId),
    "verifiedEmail": nuxieNullable(result.verifiedEmail),
    "stripeCustomerId": nuxieNullable(result.stripeCustomerId),
    "entitlements": result.entitlements,
    "features": features,
    "customerProperties": result.customerProperties.mapValues(webJSONValue),
    "webContext": nuxieNullable(webContext),
    "authoredExperienceId": nuxieNullable(result.authoredExperienceId),
    "returnRoute": nuxieNullable(result.returnRoute),
    "returnParams": nuxieNullable(result.returnParams),
    "returnMode": nuxieNullable(result.returnMode?.rawValue),
    "persistedState": nuxieNullable(result.persistedState?.mapValues(webJSONValue)),
    "sessionId": nuxieNullable(result.sessionId),
    "cancelled": result.cancelled,
  ]
}

func webFunnelErrorDictionary(_ error: WebFunnelError) -> [String: Any] {
  var retryAfterMs: Int64?
  if let retryAfter = error.retryAfter {
    let ms = (retryAfter * 1_000).rounded()
    if ms.isFinite && ms >= 0 && ms < Double(Int64.max) {
      retryAfterMs = Int64(ms)
    }
  }
  return [
    "code": error.code,
    "message": error.message,
    "statusCode": nuxieNullable(error.statusCode),
    "manageUrl": nuxieNullable(error.manageURL?.absoluteString),
    "retryAfterMs": nuxieNullable(retryAfterMs),
    "isRetryable": error.isRetryable,
  ]
}

func webSessionDictionary(_ session: WebSession) -> [String: Any] {
  [
    "sessionId": session.sessionId,
    "sessionUrl": session.sessionUrl.absoluteString,
    "expiresAtMs": Int64((session.expiresAt.timeIntervalSince1970 * 1_000).rounded()),
    "precreatedStripeSessionId": nuxieNullable(session.precreatedStripeSessionId),
  ]
}

func webSessionStatusDictionary(_ status: WebSessionStatus) -> [String: Any] {
  [
    "sessionId": status.sessionId,
    "status": status.status.rawValue,
    "authoredExperienceId": nuxieNullable(status.authoredExperienceId),
    "targetRoute": nuxieNullable(status.targetRoute),
    "returnRoute": nuxieNullable(status.returnRoute),
    "returnParams": nuxieNullable(status.returnParams),
    "returnMode": nuxieNullable(status.returnMode?.rawValue),
    "persistedState": nuxieNullable(status.persistedState?.mapValues(webJSONValue)),
    "claimToken": nuxieNullable(status.claimToken),
    "completedAtMs": nuxieNullable(status.completedAt.map { Int64(($0.timeIntervalSince1970 * 1_000).rounded()) }),
    "expiresAtMs": Int64((status.expiresAt.timeIntervalSince1970 * 1_000).rounded()),
  ]
}

private func webJSONValue(_ value: WebJSONValue) -> Any {
  switch value {
  case .null: return NSNull()
  case .bool(let flag): return flag
  case .int(let number): return number
  case .double(let number): return number.isFinite ? number : 0.0
  case .string(let text): return text
  case .array(let items): return items.map(webJSONValue)
  case .object(let fields): return fields.mapValues(webJSONValue)
  }
}

private func appActionValue(_ value: AppActionValue) -> Any {
  switch value {
  case .string(let value): value
  case .int(let value): value
  case .double(let value): value
  case .bool(let value): value
  }
}
#endif
