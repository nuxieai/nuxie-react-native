import type { Spec } from '../src/specs/NativeNuxie';
import type { FeatureAccess, FeatureSnapshot, PreviewSession, PreviewSessionState } from '../src/types';
export const empty = { state: 'unknown', all: {}, identityGeneration: '0', revision: '0' } as const;
export const inactivePreview: PreviewSessionState = { status: 'inactive' };
export const samplePreviewSession = (overrides: Partial<PreviewSession> = {}): PreviewSession => ({
  sessionId: 'ps_123',
  targetKind: 'draft',
  draftId: 'draft_1',
  draftName: 'Onboarding Refresh',
  draftSlug: 'onboarding-refresh',
  targetReleaseId: null,
  pinMode: 'follow_head',
  buildId: 'build_1',
  stateGeneration: 1,
  clockOffsetSecs: 0,
  expiresAtMs: 1_800_003_600_000,
  initialExperienceId: 'exp_welcome',
  lastPushedExperienceId: null,
  pushSeq: 0,
  deviceName: 'iPhone 16 Pro',
  namespace: 'ps:ps_123_g1',
  ...overrides,
});
export const meter = (featureId = 'exports'): FeatureAccess => ({
  featureId,
  allowed: true,
  isMetered: true,
  unlimited: false,
  balance: 1,
  endsAtMs: null,
  staleAtMs: null,
});
export function fixture() {
  let session = '';
  const listeners = new Set<(value: string) => void>();
  const calls: { method: string; args: unknown[] }[] = [];
  const record = (method: string, ...args: unknown[]) => { calls.push({ method, args }); };
  const module: Spec = {
    configure: async input => {
      record('configure', input); session = JSON.parse(input).session;
      return JSON.stringify({ contract: 4, session, nativeVersion: '0.15.0', snapshot: empty, previewState: inactivePreview });
    },
    shutdown: async (...args) => record('shutdown', ...args),
    identify: async (...args) => record('identify', ...args),
    reset: async (...args) => record('reset', ...args),
    getIdentity: async () => JSON.stringify({ distinctId: 'customer', anonymousId: 'anon', isIdentified: true }),
    trigger: async (...args) => record('trigger', ...args),
    dismiss: async (...args) => record('dismiss', ...args),
    navigate: async (...args) => { record('navigate', ...args); return true; },
    canHandleWebClaimUrl: async (url, options) => {
      record('canHandleWebClaimUrl', url, options);
      const parsedOptions = JSON.parse(options) as { claimQueryParameter?: string };
      const parsed = new URL(url);
      if (/^\/r\/[A-Za-z0-9_-]{16,256}$/.test(parsed.pathname)) return true;
      const param = parsedOptions.claimQueryParameter ?? 'nuxie_claim';
      const val = parsed.searchParams.get(param) ?? parsed.searchParams.get('nuxie_claim') ?? parsed.searchParams.get('deep_link_sub1');
      return typeof val === 'string' && /^[A-Za-z0-9_-]{16,256}$/.test(val);
    },
    canHandlePreviewUrl: async url => {
      record('canHandlePreviewUrl', url);
      try {
        const parsed = new URL(url);
        const hashParams = new URLSearchParams(parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '');
        const token = hashParams.get('token') ?? parsed.searchParams.get('token') ?? parsed.searchParams.get('nuxie_preview_token');
        return Boolean(token && (parsed.host === 'nuxie-preview' || parsed.pathname.startsWith('/nuxie-preview') || parsed.searchParams.has('nuxie_preview_token')));
      } catch {
        return false;
      }
    },
    handleDeepLink: async (attachedSession, url, options) => {
      record('handleDeepLink', attachedSession, url, options);
      if (url.includes('nuxie-preview') || url.includes('nuxie_preview_token=')) {
        return JSON.stringify({
          result: {
            kind: 'preview',
            session: samplePreviewSession(),
          },
        });
      }
      if (!url.includes('/r/')) return JSON.stringify({ result: null });
      return JSON.stringify({
        result: {
          kind: 'webClaim',
          webClaim: {
            status: 'redeemed',
            outcome: 'folded_web_person',
            kind: 'web_claim',
            isWebSessionReturn: false,
            personId: 'person_1',
            verifiedEmail: 'alice@example.com',
            stripeCustomerId: 'cus_123',
            entitlements: { pro: true },
            features: { pro: { active: true, unlimited: true, balance: null, endsAtMs: 1_800_000_000_000 } },
            customerProperties: { goal: 'focus' },
            webContext: {
              experienceId: 'exp_web_1',
              productId: 'prod_yearly',
              returnScreen: 'welcome',
              quizAnswers: { goal: 'focus', streak: 7, pro: true },
              attribution: { utm_source: 'meta' },
              values: { plan: 'yearly' },
            },
            authoredExperienceId: null,
            returnRoute: null,
            returnParams: null,
            returnMode: null,
            persistedState: null,
            sessionId: null,
            cancelled: false,
          },
        },
      });
    },
    handleIntent: async (attachedSession, options) => {
      record('handleIntent', attachedSession, options);
      return JSON.stringify({ result: null });
    },
    startPreviewSession: async (attachedSession, token, options) => {
      record('startPreviewSession', attachedSession, token, options);
      const parsedOptions = JSON.parse(options) as { deviceName?: string };
      return JSON.stringify(samplePreviewSession({ deviceName: parsedOptions.deviceName ?? 'iPhone 16 Pro' }));
    },
    resetPreviewSession: async (attachedSession, options) => {
      record('resetPreviewSession', attachedSession, options);
      const parsedOptions = JSON.parse(options) as { resetClock?: boolean };
      return JSON.stringify(samplePreviewSession({
        stateGeneration: 2,
        clockOffsetSecs: parsedOptions.resetClock === false ? 86_400 : 0,
        namespace: 'ps:ps_123_g2',
      }));
    },
    exitPreviewSession: async (...args) => record('exitPreviewSession', ...args),
    redeemWebClaimUrl: async (attachedSession, url, options) => {
      record('redeemWebClaimUrl', attachedSession, url, options);
      const parsedOptions = JSON.parse(options) as { claimQueryParameter?: string };
      let hasToken = false;
      try {
        const parsed = new URL(url);
        if (/^\/r\/[A-Za-z0-9_-]{16,256}$/.test(parsed.pathname)) {
          hasToken = true;
        } else {
          const param = parsedOptions.claimQueryParameter ?? 'nuxie_claim';
          const val = parsed.searchParams.get(param) ?? parsed.searchParams.get('nuxie_claim') ?? parsed.searchParams.get('deep_link_sub1');
          hasToken = typeof val === 'string' && /^[A-Za-z0-9_-]{16,256}$/.test(val);
        }
      } catch {
        hasToken = false;
      }
      if (!hasToken) {
        const err = new Error('URL does not carry a valid web claim token.') as Error & { code?: string; userInfo?: Record<string, unknown> };
        err.code = 'invalid_url';
        err.userInfo = {
          isWebFunnelError: true,
          code: 'invalid_url',
          message: 'URL does not carry a valid web claim token.',
          isRetryable: false,
        };
        throw err;
      }
      return JSON.stringify({
        status: 'redeemed',
        outcome: 'same_person',
        kind: 'web_session_return',
        isWebSessionReturn: true,
        personId: 'person_1',
        verifiedEmail: 'alice@example.com',
        stripeCustomerId: 'cus_123',
        entitlements: { pro: true },
        features: { pro: { active: true, unlimited: false, balance: 10, endsAtMs: null } },
        customerProperties: { tier: 'yearly' },
        webContext: null,
        authoredExperienceId: 'exp_onboarding',
        returnRoute: 'confirm',
        returnParams: { step: '2' },
        returnMode: 'replace',
        persistedState: { plan: 'yearly', steps: [1, 2] },
        sessionId: 'wss_123',
        cancelled: false,
      });
    },
    redeemWebClaimToken: async (attachedSession, token) => {
      record('redeemWebClaimToken', attachedSession, token);
      return JSON.stringify({
        status: 'redeemed',
        outcome: 'same_person',
        kind: 'web_session_return',
        isWebSessionReturn: true,
        personId: 'person_1',
        verifiedEmail: 'alice@example.com',
        stripeCustomerId: 'cus_123',
        entitlements: { pro: true },
        features: { pro: { active: true, unlimited: false, balance: 10, endsAtMs: null } },
        customerProperties: {},
        webContext: null,
        authoredExperienceId: 'exp_onboarding',
        returnRoute: 'confirm',
        returnParams: { step: '2' },
        returnMode: 'replace',
        persistedState: { plan: 'yearly', steps: [1, 2] },
        sessionId: 'wss_123',
        cancelled: false,
      });
    },
    prepareWebSession: async (attachedSession, request) => {
      record('prepareWebSession', attachedSession, request);
      return JSON.stringify({
        sessionId: 'wss_123',
        sessionUrl: 'https://demo.nuxie.app/s/tok_123',
        expiresAtMs: 1_800_000_600_000,
        precreatedStripeSessionId: 'cs_test_123',
      });
    },
    openPreparedWebSession: async (...args) => record('openPreparedWebSession', ...args),
    openWebSession: async (attachedSession, request) => {
      record('openWebSession', attachedSession, request);
      return JSON.stringify({
        sessionId: 'wss_456',
        sessionUrl: 'https://demo.nuxie.app/s/tok_456',
        expiresAtMs: 1_800_000_900_000,
        precreatedStripeSessionId: null,
      });
    },
    getWebSessionStatus: async (attachedSession, sessionId) => {
      record('getWebSessionStatus', attachedSession, sessionId);
      return JSON.stringify({
        sessionId,
        status: 'completed',
        authoredExperienceId: 'exp_onboarding',
        targetRoute: 'checkout',
        returnRoute: 'confirm',
        returnParams: { step: '2' },
        returnMode: 'replace',
        persistedState: { plan: 'yearly' },
        claimToken: 'tok_return_123',
        completedAtMs: 1_800_000_100_000,
        expiresAtMs: 1_800_000_600_000,
      });
    },
    reconcilePendingWebSession: async (...args) => record('reconcilePendingWebSession', ...args),
    hasFeature: async (_session, featureId, options) => {
      record('hasFeature', _session, featureId, options);
      return JSON.stringify(meter(featureId));
    },
    spendFeature: async (_session, featureId, options) => {
      record('spendFeature', _session, featureId, options);
      const parsed = JSON.parse(options) as { amount?: number; operation?: string };
      return JSON.stringify({
        featureId,
        operation: parsed.operation ?? 'generated-op',
        amount: parsed.amount ?? 1,
        spent: true,
        reason: null,
        balance: 0,
        unlimited: false,
      });
    },
    refreshFeatures: async (...args) => {
      record('refreshFeatures', ...args);
      return JSON.stringify({ exports: meter('exports') });
    },
    restorePurchases: async () => JSON.stringify({ type: 'noPurchases' }),
    completePurchase: async (...args) => record('completePurchase', ...args),
    completeRestore: async (...args) => record('completeRestore', ...args),
    nuxPreload: async (...args) => record('nuxPreload', ...args),
    nuxPresent: async (...args) => record('nuxPresent', ...args),
    nuxRegisterInlineSession: async (...args) => record('nuxRegisterInlineSession', ...args),
    nuxUpdateResources: async (...args) => record('nuxUpdateResources', ...args),
    nuxSetColorScheme: async (...args) => record('nuxSetColorScheme', ...args),
    nuxUpdateHandlers: async (...args) => record('nuxUpdateHandlers', ...args),
    nuxDismiss: async (...args) => record('nuxDismiss', ...args),
    nuxDisposeView: async (...args) => record('nuxDisposeView', ...args),
    nuxHandleBackPress: (...args) => { record('nuxHandleBackPress', ...args); return false; },
    completeNuxExternCall: async (...args) => record('completeNuxExternCall', ...args),
    completeNuxStoreProduct: async (...args) => record('completeNuxStoreProduct', ...args),
    completeNuxStoreHas: async (...args) => record('completeNuxStoreHas', ...args),
    completeNuxStoreStatus: async (...args) => record('completeNuxStoreStatus', ...args),
    onEvent: listener => { listeners.add(listener); return { remove: () => { listeners.delete(listener); } }; },
  };
  return { module, calls, listeners, emit(name: string, payload: unknown, override = session) {
    for (const listener of listeners) listener(JSON.stringify({ session: override, name, payload }));
  }, emitStandalone(name: string, payload: unknown) {
    for (const listener of listeners) listener(JSON.stringify({ standalone: true, name, payload }));
  }, snapshot(snapshot: FeatureSnapshot) { this.emit('features', snapshot); } };
}
export const config = { apiKeys: { ios: 'pk-ios', android: 'pk-android' } } as const;
export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
