import { NuxieError, WebFunnelError } from './errors';
import type {
  AppAction,
  FeatureAccess,
  FeatureChange,
  FeatureSnapshot,
  JsonObject,
  NuxieDeepLinkResult,
  PreviewPinMode,
  PreviewSession,
  PreviewSessionState,
  PreviewTargetKind,
  RestoreResult,
  ScalarValue,
  SpendResult,
  StartPreviewSessionOptions,
  StoreProduct,
  WebClaimContext,
  WebClaimFeatureAccess,
  WebClaimLinkOptions,
  WebClaimRedemptionResult,
  WebReturnMode,
  WebSession,
  WebSessionLifecycleStatus,
  WebSessionRequest,
  WebSessionStatus,
} from './types';

export function invalid(message: string): never { throw new NuxieError('invalidPayload', message); }
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('Expected an object');
  return value as Record<string, unknown>;
}
export function string(value: unknown): string { return typeof value === 'string' ? value : invalid('Expected a string'); }
export function bool(value: unknown): boolean { return typeof value === 'boolean' ? value : invalid('Expected a boolean'); }
export function number(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? value : invalid('Expected a finite number'); }
export function nullable<T>(value: unknown, parse: (input: unknown) => T): T | null { return value == null ? null : parse(value); }
export function text(value: string, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new NuxieError('invalidArgument', `${name} must be a non-empty string`);
  return value;
}
export function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff) throw new NuxieError('invalidArgument', 'Amount and required balance must be positive 32-bit integers');
  return value;
}
export function json(value: unknown): string {
  const seen = new Set<unknown>();
  function check(input: unknown): void {
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return;
    if (typeof input === 'number' && Number.isFinite(input)) return;
    if (typeof input !== 'object' || seen.has(input)) throw new NuxieError('invalidArgument', 'Properties must contain finite JSON values without cycles');
    if (!Array.isArray(input) && Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) throw new NuxieError('invalidArgument', 'Properties must contain plain JSON objects');
    seen.add(input);
    Object.values(input).forEach(check);
    seen.delete(input);
  }
  check(value);
  return JSON.stringify(value);
}
export function parse(value: string): Record<string, unknown> { return object(JSON.parse(value)); }
export function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
export function access(value: unknown): FeatureAccess {
  const v = object(value);
  return frozen({
    featureId: string(v.featureId),
    allowed: bool(v.allowed),
    isMetered: bool(v.isMetered),
    unlimited: bool(v.unlimited),
    balance: nullable(v.balance, number),
    endsAtMs: nullable(v.endsAtMs, number),
    staleAtMs: nullable(v.staleAtMs, number),
  });
}
export function featureMap(value: unknown): Readonly<Record<string, FeatureAccess>> {
  return frozen(Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [key, access(item)])));
}
export function featureChange(value: unknown): FeatureChange {
  const v = object(value);
  return frozen({ featureId: string(v.featureId), oldValue: nullable(v.oldValue, access), newValue: access(v.newValue) });
}
export function spend(value: unknown): SpendResult {
  const v = object(value);
  return frozen({
    featureId: string(v.featureId),
    operation: string(v.operation),
    amount: number(v.amount),
    spent: bool(v.spent),
    reason: nullable(v.reason, string),
    balance: number(v.balance),
    unlimited: bool(v.unlimited),
  });
}
function counter(value: unknown): string { const v = string(value); return /^(0|[1-9]\d*)$/.test(v) ? v : invalid('Invalid native counter'); }
export function snapshot(value: unknown): FeatureSnapshot {
  const v = object(value); const state = string(v.state);
  if (state !== 'unknown' && state !== 'ready' && state !== 'reconciling') return invalid('Unknown Feature state');
  return frozen({ state, identityGeneration: counter(v.identityGeneration), revision: counter(v.revision),
    all: Object.fromEntries(Object.entries(object(v.all)).map(([key, value]) => [key, access(value)])) });
}
export function restore(value: unknown): RestoreResult {
  const v = object(value);
  if (v.type === 'restored' || v.type === 'noPurchases') return { type: v.type };
  if (v.type === 'failed') return { type: 'failed', message: string(v.message) };
  return invalid('Unknown restore outcome');
}
function properties(value: unknown): JsonObject { const v = object(value); json(v); return frozen(v as JsonObject); }
export function action(value: unknown): AppAction {
  const v = object(value), e = object(v.experience);
  return frozen({ name: string(v.name), payload: nullable(v.payload, properties), experience: {
    experienceId: string(e.experienceId), experienceVersion: nullable(e.experienceVersion, string) } });
}
export function product(value: unknown): StoreProduct {
  const v = object(value), platform = string(v.platform);
  if (platform !== 'ios' && platform !== 'android') return invalid('Invalid product platform');
  const term = nullable(v.introductoryTerms, object);
  return frozen({ platform, productId: string(v.productId), storeProductId: string(v.storeProductId),
    basePlanId: nullable(v.basePlanId, string), purchaseOptionId: nullable(v.purchaseOptionId, string), offerId: nullable(v.offerId, string),
    placementId: nullable(v.placementId, string), displayName: nullable(v.displayName, string), description: nullable(v.description, string),
    displayPrice: nullable(v.displayPrice, string), productType: nullable(v.productType, string), period: nullable(v.period, string),
    periodCount: nullable(v.periodCount, number), billingPlan: nullable(v.billingPlan, string), eligibilityJws: nullable(v.eligibilityJws, string),
    pricingPhases: nullable(v.pricingPhases, input => {
      if (!Array.isArray(input)) return invalid('Expected pricing phases');
      return input.map(value => { const phase = object(value); return { displayPrice: string(phase.displayPrice), billingPeriod: string(phase.billingPeriod), billingCycleCount: number(phase.billingCycleCount), recurrenceMode: number(phase.recurrenceMode) }; });
    }),
    introductoryTerms: term && { price: string(term.price), period: string(term.period), periodCount: number(term.periodCount),
      cycles: number(term.cycles), paymentMode: string(term.paymentMode), displayDuration: string(term.displayDuration) } });
}
function scalar(value: unknown): ScalarValue {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return invalid('Expected a scalar value');
}
function scalarRecord(value: unknown): Readonly<Record<string, ScalarValue>> {
  return frozen(Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [key, scalar(item)])));
}
function stringRecord(value: unknown): Readonly<Record<string, string>> {
  return frozen(Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [key, string(item)])));
}
function boolRecord(value: unknown): Readonly<Record<string, boolean>> {
  return frozen(Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [key, bool(item)])));
}
function webClaimFeatureAccess(value: unknown): WebClaimFeatureAccess {
  const v = object(value);
  return frozen({
    active: bool(v.active),
    unlimited: bool(v.unlimited),
    balance: nullable(v.balance, number),
    endsAtMs: nullable(v.endsAtMs, number),
  });
}
function webClaimContext(value: unknown): WebClaimContext {
  const v = object(value);
  return frozen({
    experienceId: nullable(v.experienceId, string),
    productId: nullable(v.productId, string),
    returnScreen: nullable(v.returnScreen, string),
    quizAnswers: scalarRecord(v.quizAnswers ?? {}),
    attribution: stringRecord(v.attribution ?? {}),
    values: scalarRecord(v.values ?? {}),
  });
}
function returnMode(value: unknown): WebReturnMode {
  const mode = string(value);
  if (mode === 'push' || mode === 'replace' || mode === 'go') return mode;
  return invalid('Unknown web return mode');
}
function sessionLifecycleStatus(value: unknown): WebSessionLifecycleStatus {
  const state = string(value);
  if (state === 'prepared' || state === 'opened' || state === 'completed' || state === 'cancelled' || state === 'expired') {
    return state;
  }
  return invalid('Unknown web session lifecycle status');
}
export function webClaimRedemption(value: unknown): WebClaimRedemptionResult {
  const v = object(value);
  const kind = string(v.kind);
  const featuresObj = object(v.features ?? {});
  return frozen({
    status: string(v.status),
    outcome: string(v.outcome),
    kind,
    isWebSessionReturn: typeof v.isWebSessionReturn === 'boolean' ? v.isWebSessionReturn : kind === 'web_session_return',
    personId: nullable(v.personId, string),
    verifiedEmail: nullable(v.verifiedEmail, string),
    stripeCustomerId: nullable(v.stripeCustomerId, string),
    entitlements: boolRecord(v.entitlements ?? {}),
    features: frozen(Object.fromEntries(Object.entries(featuresObj).map(([key, item]) => [key, webClaimFeatureAccess(item)]))),
    customerProperties: properties(v.customerProperties ?? {}),
    webContext: nullable(v.webContext, webClaimContext),
    authoredExperienceId: nullable(v.authoredExperienceId, string),
    returnRoute: nullable(v.returnRoute, string),
    returnParams: nullable(v.returnParams, stringRecord),
    returnMode: nullable(v.returnMode, returnMode),
    persistedState: nullable(v.persistedState, properties),
    sessionId: nullable(v.sessionId, string),
    cancelled: typeof v.cancelled === 'boolean' ? v.cancelled : false,
  });
}
export function webFunnelError(value: unknown): WebFunnelError {
  const v = object(value);
  return new WebFunnelError(string(v.code), string(v.message), {
    statusCode: nullable(v.statusCode, number),
    manageUrl: nullable(v.manageUrl, string),
    retryAfterMs: nullable(v.retryAfterMs, number),
    isRetryable: bool(v.isRetryable),
  });
}
export function webSession(value: unknown): WebSession {
  const v = object(value);
  return frozen({
    sessionId: string(v.sessionId),
    sessionUrl: string(v.sessionUrl),
    expiresAtMs: number(v.expiresAtMs),
    precreatedStripeSessionId: nullable(v.precreatedStripeSessionId, string),
  });
}
export function webSessionStatus(value: unknown): WebSessionStatus {
  const v = object(value);
  return frozen({
    sessionId: string(v.sessionId),
    status: sessionLifecycleStatus(v.status),
    authoredExperienceId: nullable(v.authoredExperienceId, string),
    targetRoute: nullable(v.targetRoute, string),
    returnRoute: nullable(v.returnRoute, string),
    returnParams: nullable(v.returnParams, stringRecord),
    returnMode: nullable(v.returnMode, returnMode),
    persistedState: nullable(v.persistedState, properties),
    claimToken: nullable(v.claimToken, string),
    completedAtMs: nullable(v.completedAtMs, number),
    expiresAtMs: number(v.expiresAtMs),
  });
}
export function webClaimLinkOptions(options?: WebClaimLinkOptions): string {
  if (!options || options.claimQueryParameter === undefined) return '{}';
  return json({ claimQueryParameter: text(options.claimQueryParameter, 'claimQueryParameter') });
}
function previewTargetKind(value: unknown): PreviewTargetKind {
  const kind = string(value);
  if (kind === 'draft' || kind === 'production') return kind;
  return invalid('Unknown preview target kind');
}
function previewPinMode(value: unknown): PreviewPinMode {
  const mode = string(value);
  if (mode === 'pinned' || mode === 'follow_head') return mode;
  return invalid('Unknown preview pin mode');
}
export function previewSession(value: unknown): PreviewSession {
  const v = object(value);
  const sessionId = string(v.sessionId);
  const stateGeneration = number(v.stateGeneration);
  const namespace = typeof v.namespace === 'string' && v.namespace.length > 0
    ? v.namespace
    : `ps:${sessionId}_g${stateGeneration}`;
  return frozen({
    sessionId,
    targetKind: previewTargetKind(v.targetKind),
    draftId: nullable(v.draftId, string),
    draftName: nullable(v.draftName, string),
    draftSlug: nullable(v.draftSlug, string),
    targetReleaseId: nullable(v.targetReleaseId, string),
    pinMode: previewPinMode(v.pinMode),
    buildId: nullable(v.buildId, string),
    stateGeneration,
    clockOffsetSecs: number(v.clockOffsetSecs),
    expiresAtMs: number(v.expiresAtMs),
    initialExperienceId: nullable(v.initialExperienceId, string),
    lastPushedExperienceId: nullable(v.lastPushedExperienceId, string),
    pushSeq: number(v.pushSeq),
    deviceName: nullable(v.deviceName, string),
    namespace,
  });
}
export function previewSessionState(value: unknown): PreviewSessionState {
  const v = object(value);
  const status = string(v.status);
  if (status === 'inactive') return frozen({ status: 'inactive' });
  if (status === 'active') return frozen({ status: 'active', session: previewSession(v.session) });
  if (status === 'ended') {
    return frozen({
      status: 'ended',
      session: nullable(v.session, previewSession),
      reason: string(v.reason),
      message: string(v.message),
    });
  }
  return invalid('Unknown preview session state');
}
export function deepLinkResult(value: unknown): NuxieDeepLinkResult {
  const v = object(value);
  const kind = string(v.kind);
  if (kind === 'preview') {
    return frozen({ kind: 'preview', session: previewSession(v.session) });
  }
  if (kind === 'webClaim') {
    return frozen({ kind: 'webClaim', webClaim: webClaimRedemption(v.webClaim) });
  }
  return invalid('Unknown deep link result kind');
}
export function startPreviewSessionOptions(options?: StartPreviewSessionOptions): string {
  if (!options || options.deviceName === undefined) return '{}';
  return json({ deviceName: text(options.deviceName, 'deviceName') });
}
export function webSessionRequest(request: WebSessionRequest): string {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new NuxieError('invalidArgument', 'Web session request must be an object');
  }
  const payload: Record<string, unknown> = {};
  if (request.authoredExperienceId !== undefined) {
    payload.authoredExperienceId = text(request.authoredExperienceId, 'authoredExperienceId');
  }
  if (request.experienceId !== undefined) {
    payload.experienceId = text(request.experienceId, 'experienceId');
  }
  if (request.experienceVersionId !== undefined) {
    payload.experienceVersionId = text(request.experienceVersionId, 'experienceVersionId');
  }
  if (request.targetRoute !== undefined) {
    payload.targetRoute = text(request.targetRoute, 'targetRoute');
  }
  if (request.productId !== undefined) {
    payload.productId = text(request.productId, 'productId');
  }
  if (payload.targetRoute === undefined && payload.productId === undefined) {
    throw new NuxieError('invalidArgument', 'Either targetRoute or productId is required');
  }
  if (payload.targetRoute !== undefined && payload.authoredExperienceId === undefined && payload.experienceId === undefined) {
    throw new NuxieError('invalidArgument', 'authoredExperienceId or experienceId is required when targetRoute is specified');
  }
  if (request.targetParams !== undefined) {
    if (
      !request.targetParams ||
      typeof request.targetParams !== 'object' ||
      Array.isArray(request.targetParams) ||
      (Object.getPrototypeOf(request.targetParams) !== Object.prototype &&
        Object.getPrototypeOf(request.targetParams) !== null)
    ) {
      throw new NuxieError('invalidArgument', 'targetParams must be a plain string map');
    }
    const targetParams: Record<string, string> = {};
    for (const [key, item] of Object.entries(request.targetParams)) {
      if (!key || typeof item !== 'string') {
        throw new NuxieError('invalidArgument', `targetParams.${key} must be a string`);
      }
      targetParams[key] = item;
    }
    payload.targetParams = targetParams;
  }
  if (request.targetQuery !== undefined) {
    if (typeof request.targetQuery !== 'string') {
      throw new NuxieError('invalidArgument', 'targetQuery must be a string');
    }
    payload.targetQuery = request.targetQuery;
  }
  if (request.persistedState !== undefined) {
    if (
      !request.persistedState ||
      typeof request.persistedState !== 'object' ||
      Array.isArray(request.persistedState) ||
      (Object.getPrototypeOf(request.persistedState) !== Object.prototype &&
        Object.getPrototypeOf(request.persistedState) !== null)
    ) {
      throw new NuxieError('invalidArgument', 'persistedState must be a plain JSON object');
    }
    json(request.persistedState);
    payload.persistedState = request.persistedState;
  }
  if (request.locale !== undefined) payload.locale = text(request.locale, 'locale');
  if (request.customerEmail !== undefined) payload.customerEmail = text(request.customerEmail, 'customerEmail');
  return json(payload);
}
export function webSessionPayload(session: WebSession): string {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw new NuxieError('invalidArgument', 'Web session must be an object');
  }
  const sessionId = text(session.sessionId, 'sessionId');
  const sessionUrl = text(session.sessionUrl, 'sessionUrl');
  if (typeof session.expiresAtMs !== 'number' || !Number.isFinite(session.expiresAtMs) || session.expiresAtMs < 0) {
    throw new NuxieError('invalidArgument', 'expiresAtMs must be a non-negative finite number');
  }
  const payload: Record<string, unknown> = {
    sessionId,
    sessionUrl,
    expiresAtMs: Math.round(session.expiresAtMs),
  };
  if (session.precreatedStripeSessionId !== undefined && session.precreatedStripeSessionId !== null) {
    payload.precreatedStripeSessionId = text(session.precreatedStripeSessionId, 'precreatedStripeSessionId');
  }
  return json(payload);
}
