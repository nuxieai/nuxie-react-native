/** JSON values accepted by event properties and identity attributes. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
export type JsonObject = { readonly [key: string]: JsonValue };
export type ScalarValue = string | number | boolean;
export type Unsubscribe = () => void;
export type WebCheckoutRouting = 'experience_controlled' | 'prefer_web_breakout';
export type FeatureState = 'unknown' | 'reconciling' | 'ready';
export interface FeatureAccess {
  readonly featureId: string;
  readonly allowed: boolean;
  readonly isMetered: boolean;
  readonly unlimited: boolean;
  readonly balance: number | null;
  readonly endsAtMs: number | null;
  readonly staleAtMs: number | null;
}
export interface FeatureChange {
  readonly featureId: string;
  readonly oldValue: FeatureAccess | null;
  readonly newValue: FeatureAccess;
}
export interface FeatureSnapshot {
  readonly state: FeatureState;
  readonly all: Readonly<Record<string, FeatureAccess>>;
  /** Native unsigned counters are decimal strings, preserving full precision. */
  readonly identityGeneration: string;
  readonly revision: string;
}
export interface FeatureSelection { readonly state: FeatureState; readonly access: FeatureAccess | null }
export interface NuxieVersions { readonly wrapper: string; readonly native: string; readonly contract: number }
export type NuxieStatus =
  | { readonly state: 'unconfigured' | 'configuring' }
  | { readonly state: 'configured'; readonly versions: NuxieVersions }
  | { readonly state: 'failed'; readonly error: Error };
export type PurchaseResult = { type: 'purchased' | 'cancelled' | 'pending' } | { type: 'failed'; message: string };
export type RestoreResult = { type: 'restored' | 'noPurchases' } | { type: 'failed'; message: string };
export interface StoreProduct {
  readonly platform: 'ios' | 'android';
  readonly productId: string;
  readonly storeProductId: string;
  readonly basePlanId: string | null;
  readonly purchaseOptionId: string | null;
  readonly offerId: string | null;
  readonly placementId: string | null;
  readonly displayName: string | null;
  readonly description: string | null;
  readonly displayPrice: string | null;
  readonly productType: string | null;
  readonly period: string | null;
  readonly periodCount: number | null;
  readonly billingPlan: string | null;
  readonly eligibilityJws: string | null;
  /** Selected Play subscription offer phases, in billing order. Null on iOS or one-time products. */
  readonly pricingPhases: readonly { readonly displayPrice: string; readonly billingPeriod: string; readonly billingCycleCount: number; readonly recurrenceMode: number }[] | null;
  readonly introductoryTerms: {
    readonly price: string; readonly period: string; readonly periodCount: number;
    readonly cycles: number; readonly paymentMode: string; readonly displayDuration: string;
  } | null;
}
export interface PurchaseController {
  purchase(product: StoreProduct): Promise<PurchaseResult>;
  restorePurchases(): Promise<RestoreResult>;
}
export interface NuxieConfiguration {
  readonly apiKeys: { readonly ios: string; readonly android: string };
  readonly environment?: 'production' | 'development';
  readonly logLevel?: 'verbose' | 'debug' | 'info' | 'warning' | 'error' | 'none';
  readonly experiencesEnabled?: boolean;
  readonly redactSensitiveData?: boolean;
  readonly testStoreEnabled?: boolean;
  readonly webCheckoutRouting?: WebCheckoutRouting;
  readonly billing?: { readonly mode: 'native'; readonly handling?: 'full' | 'observer' }
    | { readonly mode: 'external'; readonly controller: PurchaseController };
}
export interface IdentifyOptions { readonly properties?: JsonObject; readonly propertiesSetOnce?: JsonObject }
export interface FeatureCheckOptions {
  readonly requiredBalance?: number;
  readonly refresh?: boolean;
}
export interface SpendFeatureOptions { readonly amount?: number; readonly operation?: string }
export interface SpendResult {
  readonly featureId: string;
  readonly operation: string;
  readonly amount: number;
  readonly spent: boolean;
  readonly reason: string | null;
  readonly balance: number;
  readonly unlimited: boolean;
}
export interface AppAction {
  readonly name: string;
  readonly payload: JsonObject | null;
  readonly experience: { readonly experienceId: string; readonly experienceVersion: string | null };
}
export interface WebClaimFeatureAccess {
  readonly active: boolean;
  readonly unlimited: boolean;
  readonly balance: number | null;
  readonly endsAtMs: number | null;
}
export interface WebClaimContext {
  readonly experienceId: string | null;
  readonly productId: string | null;
  readonly returnScreen: string | null;
  readonly quizAnswers: Readonly<Record<string, ScalarValue>>;
  readonly attribution: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, ScalarValue>>;
}
export interface WebClaimRedemptionResult {
  readonly status: string;
  readonly outcome: string;
  readonly kind: string;
  readonly isBreakoutReturn: boolean;
  readonly personId: string | null;
  readonly verifiedEmail: string | null;
  readonly stripeCustomerId: string | null;
  readonly entitlements: Readonly<Record<string, boolean>>;
  readonly features: Readonly<Record<string, WebClaimFeatureAccess>>;
  readonly webContext: WebClaimContext | null;
  readonly breakoutId: string | null;
}
export interface WebClaimLinkOptions {
  readonly claimQueryParameter?: string;
}
export interface WebBreakoutRequest {
  readonly experienceId: string;
  readonly productId: string;
  readonly variantId?: string;
  readonly locale?: string;
  readonly screenState?: Readonly<Record<string, ScalarValue>>;
  readonly customerEmail?: string;
}
export interface WebBreakoutSession {
  readonly breakoutId: string;
  readonly entryUrl: string;
  readonly expiresAtMs: number;
}
export interface NuxieClient {
  configure(configuration: NuxieConfiguration): Promise<void>;
  getStatus(): NuxieStatus;
  subscribeStatus(listener: () => void): Unsubscribe;
  getFeatures(): FeatureSnapshot;
  subscribeFeatures(listener: () => void): Unsubscribe;
  identify(customerId: string, options?: IdentifyOptions): Promise<void>;
  reset(): Promise<void>;
  getDistinctId(): Promise<string>;
  getAnonymousId(): Promise<string>;
  getIsIdentified(): Promise<boolean>;
  trigger(event: string, properties?: JsonObject): Promise<void>;
  dismiss(): Promise<void>;
  navigate(url: string): Promise<boolean>;
  canHandleWebClaimUrl(url: string, options?: WebClaimLinkOptions): Promise<boolean>;
  handleDeepLink(url: string, options?: WebClaimLinkOptions): Promise<WebClaimRedemptionResult | null>;
  handleIntent(options?: WebClaimLinkOptions): Promise<WebClaimRedemptionResult | null>;
  redeemWebClaim(token: string): Promise<WebClaimRedemptionResult>;
  prepareWebBreakout(request: WebBreakoutRequest): Promise<WebBreakoutSession>;
  openWebBreakout(session: WebBreakoutSession): Promise<void>;
  startWebBreakout(request: WebBreakoutRequest): Promise<WebBreakoutSession>;
  hasFeature(featureId: string, options?: FeatureCheckOptions): Promise<FeatureAccess>;
  spendFeature(featureId: string, options?: SpendFeatureOptions): Promise<SpendResult>;
  refreshFeatures(): Promise<Readonly<Record<string, FeatureAccess>>>;
  restorePurchases(): Promise<RestoreResult>;
  onFeatureChange(listener: (change: FeatureChange) => void): Unsubscribe;
  onAppAction(listener: (action: AppAction) => void): Unsubscribe;
  onWebClaimRedeemed(listener: (result: WebClaimRedemptionResult) => void): Unsubscribe;
  onError(listener: (error: Error) => void): Unsubscribe;
  shutdown(): Promise<void>;
}
