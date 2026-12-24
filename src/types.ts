import type { WebFunnelError } from './errors';

/** JSON values accepted by event properties and identity attributes. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
export type JsonObject = { readonly [key: string]: JsonValue };
export type ScalarValue = string | number | boolean;
export type Unsubscribe = () => void;
export type WebReturnMode = 'push' | 'replace' | 'go';
export type WebSessionLifecycleStatus = 'prepared' | 'opened' | 'completed' | 'cancelled' | 'expired';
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
export type NuxiePurchaseController = PurchaseController;
export interface NuxieDiagnosticsError {
  readonly code: string;
  readonly message: string;
}
export interface NuxieDiagnostics {
  readonly sdkVersion: string;
  readonly nativeVersion: string | null;
  readonly contract: number;
  readonly configured: boolean;
  readonly status: NuxieStatus['state'];
  readonly featureState: FeatureState;
  readonly distinctId: string | null;
  readonly isIdentified: boolean;
  readonly featureCount: number;
  readonly lastError: NuxieDiagnosticsError | null;
  readonly hints: readonly string[];
}
export type NuxiePreviewMode = 'automatic' | 'enabled' | 'disabled';
export type PreviewTargetKind = 'draft' | 'production';
export type PreviewPinMode = 'pinned' | 'follow_head';
export type PreviewSessionEndedReason =
  | 'expired'
  | 'revoked'
  | 'draft_published'
  | 'draft_discarded'
  | 'release_superseded'
  | 'platform_mismatch'
  | (string & {});

export interface PreviewSession {
  readonly sessionId: string;
  readonly targetKind: PreviewTargetKind;
  readonly draftId: string | null;
  readonly draftName: string | null;
  readonly draftSlug: string | null;
  readonly targetReleaseId: string | null;
  readonly pinMode: PreviewPinMode;
  readonly buildId: string | null;
  readonly stateGeneration: number;
  readonly clockOffsetSecs: number;
  readonly expiresAtMs: number;
  readonly initialExperienceId: string | null;
  readonly lastPushedExperienceId: string | null;
  readonly pushSeq: number;
  readonly deviceName: string | null;
  readonly namespace: string;
}

export type PreviewSessionState =
  | { readonly status: 'inactive' }
  | { readonly status: 'active'; readonly session: PreviewSession }
  | {
      readonly status: 'ended';
      readonly session: PreviewSession | null;
      readonly reason: PreviewSessionEndedReason;
      readonly message: string;
    };

export interface StartPreviewSessionOptions {
  readonly deviceName?: string;
}

export type NuxieDeepLinkResult =
  | { readonly kind: 'preview'; readonly session: PreviewSession }
  | { readonly kind: 'webClaim'; readonly webClaim: WebClaimRedemptionResult };

export interface NuxieConfiguration {
  readonly apiKeys: { readonly ios: string; readonly android: string };
  readonly environment?: 'production' | 'development';
  readonly logLevel?: 'verbose' | 'debug' | 'info' | 'warning' | 'error' | 'none';
  readonly experiencesEnabled?: boolean;
  readonly redactSensitiveData?: boolean;
  readonly testStoreEnabled?: boolean;
  readonly previewMode?: NuxiePreviewMode;
  readonly previewOverlayEnabled?: boolean;
  readonly previewUrlScheme?: string;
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
  readonly isWebSessionReturn: boolean;
  readonly personId: string | null;
  readonly verifiedEmail: string | null;
  readonly stripeCustomerId: string | null;
  readonly entitlements: Readonly<Record<string, boolean>>;
  readonly features: Readonly<Record<string, WebClaimFeatureAccess>>;
  readonly customerProperties: JsonObject;
  readonly webContext: WebClaimContext | null;
  readonly authoredExperienceId: string | null;
  readonly returnRoute: string | null;
  readonly returnParams: Readonly<Record<string, string>> | null;
  readonly returnMode: WebReturnMode | null;
  readonly persistedState: JsonObject | null;
  readonly sessionId: string | null;
  readonly cancelled: boolean;
}
export interface WebClaimLinkOptions {
  readonly claimQueryParameter?: string;
}
export interface WebSessionRequest {
  readonly authoredExperienceId?: string;
  readonly experienceId?: string;
  readonly experienceVersionId?: string;
  readonly targetRoute?: string;
  readonly targetParams?: Readonly<Record<string, string>>;
  readonly targetQuery?: string;
  readonly persistedState?: JsonObject;
  readonly productId?: string;
  readonly locale?: string;
  readonly customerEmail?: string;
}
export interface WebSession {
  readonly sessionId: string;
  readonly sessionUrl: string;
  readonly expiresAtMs: number;
  readonly precreatedStripeSessionId: string | null;
}
export interface WebSessionStatus {
  readonly sessionId: string;
  readonly status: WebSessionLifecycleStatus;
  readonly authoredExperienceId: string | null;
  readonly targetRoute: string | null;
  readonly returnRoute: string | null;
  readonly returnParams: Readonly<Record<string, string>> | null;
  readonly returnMode: WebReturnMode | null;
  readonly persistedState: JsonObject | null;
  readonly claimToken: string | null;
  readonly completedAtMs: number | null;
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
  canHandlePreviewUrl(url: string): Promise<boolean>;
  handleDeepLink(url: string, options?: WebClaimLinkOptions): Promise<NuxieDeepLinkResult | null>;
  handleIntent(options?: WebClaimLinkOptions): Promise<NuxieDeepLinkResult | null>;
  getPreviewSessionState(): PreviewSessionState;
  subscribePreviewSessionState(listener: () => void): Unsubscribe;
  startPreviewSession(token: string, options?: StartPreviewSessionOptions): Promise<PreviewSession>;
  resetPreviewSession(resetClock?: boolean): Promise<PreviewSession>;
  exitPreviewSession(): Promise<void>;
  onPreviewSessionStateChanged(listener: (state: PreviewSessionState) => void): Unsubscribe;
  redeemWebClaimUrl(url: string, options?: WebClaimLinkOptions): Promise<WebClaimRedemptionResult>;
  redeemWebClaimToken(token: string): Promise<WebClaimRedemptionResult>;
  prepareWebSession(request: WebSessionRequest): Promise<WebSession>;
  openWebSession(session: WebSession): Promise<void>;
  openWebSession(request: WebSessionRequest): Promise<WebSession>;
  getWebSessionStatus(sessionId: string): Promise<WebSessionStatus>;
  reconcilePendingWebSession(): Promise<void>;
  hasFeature(featureId: string, options?: FeatureCheckOptions): Promise<FeatureAccess>;
  spendFeature(featureId: string, options?: SpendFeatureOptions): Promise<SpendResult>;
  refreshFeatures(): Promise<Readonly<Record<string, FeatureAccess>>>;
  restorePurchases(): Promise<RestoreResult>;
  onFeatureChange(listener: (change: FeatureChange) => void): Unsubscribe;
  onAppAction(listener: (action: AppAction) => void): Unsubscribe;
  onWebClaimRedeemed(listener: (result: WebClaimRedemptionResult) => void): Unsubscribe;
  onWebClaimFailed(listener: (error: WebFunnelError) => void): Unsubscribe;
  onError(listener: (error: Error) => void): Unsubscribe;
  diagnose(): Promise<NuxieDiagnostics>;
  shutdown(): Promise<void>;
}
