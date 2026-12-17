import { NuxieError } from './errors';
import type {
  AppAction,
  FeatureAccess,
  FeatureChange,
  FeatureSnapshot,
  JsonObject,
  RestoreResult,
  ScalarValue,
  SpendResult,
  StoreProduct,
  WebBreakoutRequest,
  WebBreakoutSession,
  WebClaimContext,
  WebClaimFeatureAccess,
  WebClaimLinkOptions,
  WebClaimRedemptionResult,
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
export function webClaimRedemption(value: unknown): WebClaimRedemptionResult {
  const v = object(value);
  const kind = string(v.kind);
  const featuresObj = object(v.features ?? {});
  return frozen({
    status: string(v.status),
    outcome: string(v.outcome),
    kind,
    isBreakoutReturn: typeof v.isBreakoutReturn === 'boolean' ? v.isBreakoutReturn : kind === 'breakout_return',
    personId: nullable(v.personId, string),
    verifiedEmail: nullable(v.verifiedEmail, string),
    stripeCustomerId: nullable(v.stripeCustomerId, string),
    entitlements: boolRecord(v.entitlements ?? {}),
    features: frozen(Object.fromEntries(Object.entries(featuresObj).map(([key, item]) => [key, webClaimFeatureAccess(item)]))),
    webContext: nullable(v.webContext, webClaimContext),
    breakoutId: nullable(v.breakoutId, string),
  });
}
export function webBreakoutSession(value: unknown): WebBreakoutSession {
  const v = object(value);
  return frozen({
    breakoutId: string(v.breakoutId),
    entryUrl: string(v.entryUrl),
    expiresAtMs: number(v.expiresAtMs),
  });
}
export function webClaimLinkOptions(options?: WebClaimLinkOptions): string {
  if (!options || options.claimQueryParameter === undefined) return '{}';
  return json({ claimQueryParameter: text(options.claimQueryParameter, 'claimQueryParameter') });
}
export function webBreakoutRequest(request: WebBreakoutRequest): string {
  if (!request || typeof request !== 'object') throw new NuxieError('invalidArgument', 'Breakout request must be an object');
  const payload: Record<string, unknown> = {
    experienceId: text(request.experienceId, 'experienceId'),
    productId: text(request.productId, 'productId'),
  };
  if (request.variantId !== undefined) payload.variantId = text(request.variantId, 'variantId');
  if (request.locale !== undefined) payload.locale = text(request.locale, 'locale');
  if (request.customerEmail !== undefined) payload.customerEmail = text(request.customerEmail, 'customerEmail');
  if (request.screenState !== undefined) {
    if (
      !request.screenState ||
      typeof request.screenState !== 'object' ||
      Array.isArray(request.screenState) ||
      (Object.getPrototypeOf(request.screenState) !== Object.prototype &&
        Object.getPrototypeOf(request.screenState) !== null)
    ) {
      throw new NuxieError('invalidArgument', 'screenState must be a plain scalar map');
    }
    const screenState: Record<string, ScalarValue> = {};
    for (const [key, item] of Object.entries(request.screenState)) {
      if (typeof item !== 'string' && typeof item !== 'boolean' && !(typeof item === 'number' && Number.isFinite(item))) {
        throw new NuxieError('invalidArgument', `screenState.${key} must be a string, finite number, or boolean`);
      }
      screenState[key] = item;
    }
    payload.screenState = screenState;
  }
  return json(payload);
}
export function webBreakoutSessionPayload(session: WebBreakoutSession): string {
  if (!session || typeof session !== 'object') throw new NuxieError('invalidArgument', 'Breakout session must be an object');
  const breakoutId = text(session.breakoutId, 'breakoutId');
  const entryUrl = text(session.entryUrl, 'entryUrl');
  if (typeof session.expiresAtMs !== 'number' || !Number.isFinite(session.expiresAtMs) || session.expiresAtMs < 0) {
    throw new NuxieError('invalidArgument', 'expiresAtMs must be a non-negative finite number');
  }
  return json({ breakoutId, entryUrl, expiresAtMs: Math.round(session.expiresAtMs) });
}
