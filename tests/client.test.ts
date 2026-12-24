import { describe, expect, test } from 'bun:test';
import { createClient } from '../src/client';
import { WebFunnelError } from '../src/errors';
import { config, deferred, empty, fixture, meter, samplePreviewSession } from './native-fixture';

function harness() { const native = fixture(); return { native, client: createClient(async () => ({ module: native.module, platform: 'ios' })) }; }
const premiumMeter = meter('premium');
const aMeter = meter('a');
const bMeter = meter('b');
describe('client lifecycle', () => {
  test('identical concurrent setup shares work, conflicting setup fails', async () => {
    const { native, client } = harness();
    const first = client.configure(config), second = client.configure({ ...config });
    expect(first).toBe(second); await first;
    expect(native.calls.filter(c => c.method === 'configure')).toHaveLength(1);
    const status = client.getStatus();
    expect(status.state).toBe('configured');
    if (status.state === 'configured') {
      expect(status.versions).toEqual({ wrapper: '0.15.0', native: '0.15.0', contract: 4 });
    }
    await expect(client.configure({ ...config, environment: 'development' })).rejects.toMatchObject({ code: 'alreadyConfigured' });
  });
  test('forwards experiencesEnabled, redactSensitiveData, testStoreEnabled, and preview configuration options', async () => {
    const { native, client } = harness();
    await client.configure({
      ...config,
      experiencesEnabled: false,
      redactSensitiveData: false,
      testStoreEnabled: true,
      previewMode: 'enabled',
      previewOverlayEnabled: false,
      previewUrlScheme: 'stillwater',
    });
    const configured = JSON.parse(String(native.calls[0]?.args[0]));
    expect(configured.experiencesEnabled).toBe(false);
    expect(configured.redactSensitiveData).toBe(false);
    expect(configured.testStoreEnabled).toBe(true);
    expect(configured.previewMode).toBe('enabled');
    expect(configured.previewOverlayEnabled).toBe(false);
    expect(configured.previewUrlScheme).toBe('stillwater');
    expect(configured.contract).toBe(4);
  });
  test('subscribes before native startup, fences initial snapshot behind newer event', async () => {
    const { native, client } = harness(), configure = native.module.configure;
    native.module.configure = async input => {
      const response = await configure(input);
      native.snapshot({ ...empty, revision: '9007199254740993', state: 'ready', all: { premium: premiumMeter } });
      return response;
    };
    await client.configure(config);
    expect(client.getFeatures().all.premium).toEqual(premiumMeter);
    expect(client.getFeatures().revision).toBe('9007199254740993');
  });
  test('failed setup detaches and permits deliberate retry', async () => {
    const { native, client } = harness(), configure = native.module.configure;
    native.module.configure = async () => { throw new Error('offline'); };
    await expect(client.configure(config)).rejects.toThrow('offline');
    expect(client.getStatus().state).toBe('failed'); expect(native.listeners.size).toBe(0);
    native.module.configure = configure; await client.configure(config);
    expect(client.getStatus().state).toBe('configured');
  });
  test('shutdown works before setup and permits new configuration afterwards', async () => {
    const { native, client } = harness();
    await client.shutdown(); await client.configure(config); await client.shutdown();
    expect(native.listeners.size).toBe(0); expect(client.getStatus().state).toBe('unconfigured');
    await client.configure({ ...config, environment: 'development' });
    expect(client.getStatus().state).toBe('configured');
  });
  test('imports public API without loading a native runtime', async () => {
    const api = await import('../src/index'); expect(api.nuxie.getStatus().state).toBe('unconfigured');
  });
});
describe('Feature authority', () => {
  test('immutable snapshots preserve unchanged selected Feature references', async () => {
    const { native, client } = harness(); await client.configure(config);
    native.snapshot({ ...empty, revision: '1', state: 'ready', all: { a: aMeter } });
    const first = client.getFeatures();
    native.snapshot({ ...empty, revision: '2', state: 'ready', all: { a: aMeter, b: bMeter } });
    expect(client.getFeatures().all.a).toBe(first.all.a);
    expect(Object.isFrozen(first.all.a)).toBe(true);
    native.snapshot({ ...empty, revision: '1', state: 'ready', all: {} });
    expect(client.getFeatures().all.b).toEqual(bMeter);
    native.emit('features', { ...empty, revision: '3', state: 'ready', all: {} }, 'old-runtime');
    expect(client.getFeatures().all.b).toEqual(bMeter);
  });
  test('an identity transition rejects delayed feature reads', async () => {
    const { native, client } = harness(); await client.configure(config);
    const response = deferred<string>(); native.module.hasFeature = () => response.promise;
    const request = client.hasFeature('a', { refresh: true });
    await client.identify('customer-b'); response.resolve(JSON.stringify(aMeter));
    await expect(request).rejects.toMatchObject({ code: 'staleOperation' });
    expect(client.getFeatures().all).toEqual({});
  });
  test('spendFeature preserves stable operation ID and returns server balance', async () => {
    const { client } = harness(); await client.configure(config);
    const result = await client.spendFeature('exports', { amount: 1, operation: 'export-42' });
    expect(result.spent).toBe(true); expect(result.reason).toBeNull(); expect(result.balance).toBe(0);
    expect(result.operation).toBe('export-42'); expect(result.featureId).toBe('exports');
  });
  test('refreshFeatures returns frozen FeatureAccess map and navigate forwards URL', async () => {
    const { native, client } = harness(); await client.configure(config);
    const refreshed = await client.refreshFeatures();
    expect(refreshed.exports).toEqual(meter('exports'));
    expect(Object.isFrozen(refreshed)).toBe(true);
    expect(await client.navigate('nuxie://experience/offer')).toBe(true);
    expect(native.calls.at(-1)?.method).toBe('navigate');
    expect(native.calls.at(-1)?.args[1]).toBe('nuxie://experience/offer');
  });
  test('rejects fractional, unsafe, nonfinite or cyclic application input before native call', async () => {
    const { native, client } = harness(); await client.configure(config);
    await expect(client.hasFeature('a', { requiredBalance: 0.5 })).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.spendFeature('a', { amount: Number.MAX_SAFE_INTEGER + 1, operation: 'op' })).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.navigate('   ')).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.trigger('event', { amount: NaN })).rejects.toMatchObject({ code: 'invalidArgument' });
    const cyclic: Record<string, never> = {}; Object.defineProperty(cyclic, 'cycle', { value: cyclic, enumerable: true });
    await expect(client.trigger('event', cyclic)).rejects.toMatchObject({ code: 'invalidArgument' });
    expect(native.calls).toHaveLength(1);
  });
});
describe('events and commerce', () => {
  test('App Actions preserve authored payload and context, fence sessions, and unsubscribe', async () => {
    const { native, client } = harness(); await client.configure(config);
    const action = { name: 'sdk_lab_continue', payload: { source: 'authored_experience' },
      experience: { experienceId: 'experience-1', experienceVersion: 'version-2' } };
    const received: unknown[] = [];
    const unsubscribe = client.onAppAction(value => received.push(value));
    native.emit('appAction', action, 'retired-session');
    expect(received).toEqual([]);
    native.emit('appAction', action);
    expect(received).toEqual([action]);
    expect(Object.isFrozen(received[0])).toBe(true);
    unsubscribe(); native.emit('appAction', action);
    expect(received).toHaveLength(1);
  });
  test('one throwing observer does not prevent other observers receiving feature changes', async () => {
    const { native, client } = harness(); await client.configure(config);
    let received = 0, errors = 0;
    client.onError(() => { errors++; }); client.onFeatureChange(() => { throw Error('app listener'); }); client.onFeatureChange(() => { received++; });
    native.emit('featureChange', { featureId: 'premium', oldValue: null, newValue: premiumMeter });
    expect(received).toBe(1); expect(errors).toBe(1);
  });
  test('external restore settles once, hiding transport IDs from the controller', async () => {
    const { native, client } = harness(); let restores = 0;
    await client.configure({ ...config, billing: { mode: 'external', controller: {
      purchase: async () => ({ type: 'cancelled' }), restorePurchases: async () => { restores++; return { type: 'noPurchases' }; },
    } } });
    native.emit('restore', { requestId: 'r1' }); native.emit('restore', { requestId: 'r1' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(restores).toBe(1); expect(native.calls.filter(c => c.method === 'completeRestore')).toHaveLength(1);
    expect(native.calls.at(-1)?.args[2]).toBe('{"type":"noPurchases"}');
  });
});

test('reentrant configuration from a status observer shares the pending promise', async () => {
  const { client } = harness(); let nested: Promise<void> | undefined;
  client.subscribeStatus(() => { if (client.getStatus().state === 'configuring') nested = client.configure(config); });
  const setup = client.configure(config); expect(nested).toBe(setup); await setup;
});

test('external purchases retain exact selected offer and settle each outcome once', async () => {
  const { native, client } = harness();
  const product = { platform: 'android', productId: 'nuxie-product', storeProductId: 'play-product',
    basePlanId: 'annual', offerId: 'intro-2026', purchaseOptionId: null, placementId: 'paywall',
    displayName: 'Premium', description: null, displayPrice: '$0.00', productType: 'subscription',
    period: 'year', periodCount: 1, billingPlan: null, eligibilityJws: 'signed-eligibility', introductoryTerms: null,
    pricingPhases: [{ displayPrice: '$0.00', billingPeriod: 'P1W', billingCycleCount: 1, recurrenceMode: 2 },
      { displayPrice: '$49.99', billingPeriod: 'P1Y', billingCycleCount: 0, recurrenceMode: 1 }] };
  let calls = 0;
  const outcomes = [{ type: 'purchased' }, { type: 'cancelled' }, { type: 'pending' }, { type: 'failed', message: 'Declined' }] as const;
  await client.configure({ ...config, billing: { mode: 'external', controller: {
    purchase: async selected => { expect(selected).toEqual(product); expect(Object.isFrozen(selected.pricingPhases)).toBe(true); return outcomes[calls++]; },
    restorePurchases: async () => ({ type: 'noPurchases' }),
  } } });
  for (let i = 0; i < outcomes.length; i++) {
    native.emit('purchase', { requestId: `p${i}`, product });
    native.emit('purchase', { requestId: `p${i}`, product });
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  expect(calls).toBe(4);
  expect(native.calls.filter(c => c.method === 'completePurchase').map(c => JSON.parse(String(c.args[2])))).toEqual(outcomes);
});

test('a controller rejection becomes a failed native completion without leaking its exception', async () => {
  const { native, client } = harness();
  await client.configure({ ...config, billing: { mode: 'external', controller: {
    purchase: async () => ({ type: 'cancelled' }), restorePurchases: async () => { throw new Error('private vendor diagnostics'); },
  } } });
  native.emit('restore', { requestId: 'failure' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(native.calls.at(-1)?.args[2]).toBe('{"type":"failed","message":"External purchase controller failed"}');
});

test('an external completion from an old session cannot settle a new native request', async () => {
  const { native, client } = harness();
  const result = deferred<{ type: 'restored' }>();
  await client.configure({ ...config, billing: { mode: 'external', controller: {
    purchase: async () => ({ type: 'cancelled' }), restorePurchases: () => result.promise,
  } } });
  native.emit('restore', { requestId: 'old-restore' });
  await client.shutdown(); await client.configure(config);
  result.resolve({ type: 'restored' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(native.calls.filter(c => c.method === 'completeRestore')).toHaveLength(0);
});

describe('Web Funnel and Web Surface Session APIs', () => {
  test('canHandleWebClaimUrl works before configure and forwards custom query param', async () => {
    const { native, client } = harness();
    expect(await client.canHandleWebClaimUrl('https://demo.nuxie.app/r/abcdefghijklmnop')).toBe(true);
    expect(await client.canHandleWebClaimUrl('https://demo.nuxie.app/welcome?custom_claim=abcdefghijklmnop', { claimQueryParameter: 'custom_claim' })).toBe(true);
    expect(await client.canHandleWebClaimUrl('https://demo.nuxie.app/home', { claimQueryParameter: 'custom_claim' })).toBe(false);
    expect(await client.canHandleWebClaimUrl('   ')).toBe(false);
    const forwarded = native.calls.filter(c => c.method === 'canHandleWebClaimUrl');
    expect(forwarded).toHaveLength(3);
    expect(JSON.parse(String(forwarded[1]?.args[1]))).toEqual({ claimQueryParameter: 'custom_claim' });
  });

  test('handleDeepLink, handleIntent, redeemWebClaimUrl, redeemWebClaimToken, and Web Surface Session APIs round-trip cleanly', async () => {
    const { native, client } = harness();
    await client.configure(config);

    const noClaim = await client.handleDeepLink('https://demo.nuxie.app/home');
    expect(noClaim).toBeNull();

    const redeemed = await client.handleDeepLink('https://demo.nuxie.app/r/tok_abc');
    expect(redeemed?.kind).toBe('webClaim');
    if (redeemed?.kind === 'webClaim') {
      expect(redeemed.webClaim.status).toBe('redeemed');
      expect(redeemed.webClaim.isWebSessionReturn).toBe(false);
      expect(redeemed.webClaim.webContext?.quizAnswers).toEqual({ goal: 'focus', streak: 7, pro: true });
    }
    expect(Object.isFrozen(redeemed)).toBe(true);

    expect(await client.handleIntent({ claimQueryParameter: 'claim' })).toBeNull();

    const urlClaim = await client.redeemWebClaimUrl('https://demo.nuxie.app/welcome?custom_claim=tok_session_123456', { claimQueryParameter: 'custom_claim' });
    expect(urlClaim.isWebSessionReturn).toBe(true);
    expect(urlClaim.sessionId).toBe('wss_123');
    expect(urlClaim.customerProperties).toEqual({ tier: 'yearly' });
    await expect(client.redeemWebClaimUrl('https://demo.nuxie.app/home')).rejects.toMatchObject({
      name: 'WebFunnelError',
      code: 'invalid_url',
    });

    const sessionClaim = await client.redeemWebClaimToken('tok_session_123456');
    expect(sessionClaim.isWebSessionReturn).toBe(true);
    expect(sessionClaim.sessionId).toBe('wss_123');
    expect(sessionClaim.returnRoute).toBe('confirm');
    expect(sessionClaim.returnMode).toBe('replace');
    expect(sessionClaim.persistedState).toEqual({ plan: 'yearly', steps: [1, 2] });

    const prepared = await client.prepareWebSession({
      authoredExperienceId: 'exp_onboarding',
      targetRoute: 'checkout',
      targetParams: { plan: 'yearly' },
      targetQuery: 'promo=launch',
      persistedState: { plan: 'yearly', discount: 40, nested: { annual: true } },
      productId: 'price_yearly',
      customerEmail: 'alice@example.com',
    });
    expect(prepared).toEqual({
      sessionId: 'wss_123',
      sessionUrl: 'https://demo.nuxie.app/s/tok_123',
      expiresAtMs: 1_800_000_600_000,
      precreatedStripeSessionId: 'cs_test_123',
    });
    await client.openWebSession(prepared);
    expect(native.calls.at(-1)?.method).toBe('openPreparedWebSession');

    const opened = await client.openWebSession({ experienceId: 'exp_paywall', productId: 'price_yearly' });
    expect(opened.sessionId).toBe('wss_456');

    const sessionStatus = await client.getWebSessionStatus('wss_123');
    expect(sessionStatus.status).toBe('completed');
    expect(sessionStatus.returnMode).toBe('replace');
    expect(sessionStatus.claimToken).toBe('tok_return_123');
    expect(Object.isFrozen(sessionStatus)).toBe(true);

    await client.reconcilePendingWebSession();
    expect(native.calls.at(-1)?.method).toBe('reconcilePendingWebSession');

    const received: unknown[] = [];
    const failed: WebFunnelError[] = [];
    const off = client.onWebClaimRedeemed(value => received.push(value));
    const offFailed = client.onWebClaimFailed(error => failed.push(error));
    const failurePayload = {
      code: 'claim_expired',
      message: 'Claim expired',
      statusCode: 410,
      manageUrl: 'https://demo.nuxie.app/manage',
      retryAfterMs: null,
      isRetryable: false,
    };
    native.emit('webClaimRedeemed', sessionClaim);
    native.emit('webClaimFailed', failurePayload);
    expect(received).toEqual([sessionClaim]);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toBeInstanceOf(WebFunnelError);
    expect(failed[0]?.code).toBe('claim_expired');

    native.emit('features', { state: 'ready', identityGeneration: '2', revision: '1', all: {} });
    // Stale identity generation (< 2) is dropped
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '1' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '1' });
    expect(received).toHaveLength(1);
    expect(failed).toHaveLength(1);
    // Current identity generation is delivered
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '2' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '2' });
    expect(received).toHaveLength(2);
    expect(failed).toHaveLength(2);

    // First sign-in from anonymous preserves personGeneration: suppressed only while in flight,
    // then delivered at unchanged generation once identify resolves
    let releaseFirstSignIn!: () => void;
    native.module.identify = () => new Promise<void>(resolve => { releaseFirstSignIn = resolve; });
    const firstSignIn = client.identify('user_1');
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '2' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '2' });
    expect(received).toHaveLength(2);
    expect(failed).toHaveLength(2);
    releaseFirstSignIn();
    await firstSignIn;
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '2' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '2' });
    expect(received).toHaveLength(3);
    expect(failed).toHaveLength(3);

    // Account switch from identified user increments personGeneration: suppressed while in flight
    // AND after identify resolves until features.identityGeneration advances (async Android queue)
    let releaseIdentify!: () => void;
    native.module.identify = () => new Promise<void>(resolve => { releaseIdentify = resolve; });
    const pendingIdentify = client.identify('user_2');
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '2' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '2' });
    expect(received).toHaveLength(3);
    expect(failed).toHaveLength(3);
    releaseIdentify();
    await pendingIdentify;
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '2' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '2' });
    expect(received).toHaveLength(3);
    expect(failed).toHaveLength(3);
    // Delivered once generation advances to 3
    native.emit('features', { state: 'ready', identityGeneration: '3', revision: '1', all: {} });
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '3' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '3' });
    expect(received).toHaveLength(4);
    expect(failed).toHaveLength(4);
    off();
    offFailed();
    native.emit('webClaimRedeemed', { ...sessionClaim, identityGeneration: '3' });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '3' });
    expect(received).toHaveLength(4);
    expect(failed).toHaveLength(4);

    // Same-customer property-only identify does not abort an in-flight openWebSession
    let releaseOpen!: (value: string) => void;
    native.module.openWebSession = () => new Promise<string>(resolve => { releaseOpen = resolve; });
    native.module.identify = async () => undefined;
    const inflightOpen = client.openWebSession({ experienceId: 'exp_paywall', productId: 'price_yearly' });
    await client.identify('user_2', { properties: { plan: 'pro' } });
    releaseOpen(JSON.stringify({ sessionId: 'wss_same_user', sessionUrl: 'https://demo.nuxie.app/s/tok_same_user', expiresAtMs: 1_800_000_900_000, precreatedStripeSessionId: null }));
    expect((await inflightOpen).sessionId).toBe('wss_same_user');

    // Rejected WebFunnelError from previous customer becomes staleOperation after customer switch
    let rejectClaim!: (error: Error) => void;
    native.module.redeemWebClaimToken = () => new Promise<string>((_resolve, reject) => { rejectClaim = reject; });
    const inflightClaim = client.redeemWebClaimToken('abcdefghijklmnop');
    await client.identify('user_3');
    const oldErr = new Error('Claim expired') as Error & { code?: string; userInfo?: Record<string, unknown> };
    oldErr.code = 'claim_expired';
    oldErr.userInfo = { isWebFunnelError: true, code: 'claim_expired', message: 'Claim expired', statusCode: 410, manageUrl: 'https://demo.nuxie.app/manage', isRetryable: false };
    rejectClaim(oldErr);
    await expect(inflightClaim).rejects.toMatchObject({ code: 'staleOperation' });

    // Overlapping resets where BOTH reject preserve confirmedIdentifiedId so the next
    // account switch still fences stale claim events behind a generation bump
    native.emit('features', { state: 'ready', identityGeneration: '4', revision: '1', all: {} });
    let rejectResetA!: (error: Error) => void;
    let rejectResetB!: (error: Error) => void;
    let bothResetCalls = 0;
    native.module.reset = () => new Promise<void>((_resolve, reject) => {
      bothResetCalls += 1;
      if (bothResetCalls === 1) rejectResetA = reject;
      else rejectResetB = reject;
    });
    const rA = client.reset();
    const rB = client.reset();
    const settled = Promise.allSettled([rA, rB]);
    rejectResetA(new Error('reset A failed'));
    rejectResetB(new Error('reset B failed'));
    const [resA, resB] = await settled;
    expect(resA.status).toBe('rejected');
    expect(resB.status).toBe('rejected');
    const switchFailures: WebFunnelError[] = [];
    const offSwitchFailed = client.onWebClaimFailed(error => switchFailures.push(error));
    await client.identify('user_4');
    // Confirmed user was still 'user_3', so switching to 'user_4' must fence gen 4 until gen 5 arrives
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '4' });
    expect(switchFailures).toHaveLength(0);
    native.emit('features', { state: 'ready', identityGeneration: '5', revision: '1', all: {} });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '5' });
    expect(switchFailures).toHaveLength(1);
    offSwitchFailed();

    // Overlapping resets where the first fails and the second succeeds advance floor once
    let rejectFirstReset!: (error: Error) => void;
    let resolveSecondReset!: () => void;
    let resetCalls = 0;
    native.module.reset = () => new Promise<void>((resolve, reject) => {
      resetCalls += 1;
      if (resetCalls === 1) rejectFirstReset = reject;
      else resolveSecondReset = resolve;
    });
    const resetFailures: WebFunnelError[] = [];
    const offResetFailed = client.onWebClaimFailed(error => resetFailures.push(error));
    const firstReset = client.reset();
    const secondReset = client.reset();
    rejectFirstReset(new Error('reset failed'));
    await expect(firstReset).rejects.toThrow('reset failed');
    resolveSecondReset();
    await secondReset;
    native.emit('features', { state: 'ready', identityGeneration: '6', revision: '1', all: {} });
    native.emit('webClaimFailed', { ...failurePayload, identityGeneration: '6' });
    expect(resetFailures).toHaveLength(1);
    offResetFailed();

    // Invalid WebSessionRequest and claim payloads are rejected before native invocation
    await expect(client.redeemWebClaimUrl('   ')).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.redeemWebClaimToken('   ')).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.prepareWebSession({})).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.prepareWebSession({ targetRoute: 'checkout' })).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.prepareWebSession({
      experienceId: 'exp_paywall',
      productId: 'price_yearly',
      persistedState: new Map([['plan', 'yearly']]) as unknown as Record<string, string>,
    })).rejects.toMatchObject({ code: 'invalidArgument' });
  });

  test('maps structured native WebFunnelError userInfo to WebFunnelError instance', async () => {
    const { native, client } = harness();
    await client.configure(config);
    native.module.redeemWebClaimToken = async () => {
      const err = new Error('Claim expired') as Error & { code?: string; userInfo?: Record<string, unknown> };
      err.code = 'claim_expired';
      err.userInfo = {
        isWebFunnelError: true,
        code: 'claim_expired',
        message: 'Claim expired',
        statusCode: 410,
        manageUrl: 'https://demo.nuxie.app/manage',
        retryAfterMs: 2500,
        isRetryable: false,
      };
      throw err;
    };
    try {
      await client.redeemWebClaimToken('tok_expired');
      expect.unreachable('should have thrown WebFunnelError');
    } catch (error) {
      expect(error).toBeInstanceOf(WebFunnelError);
      const webErr = error as WebFunnelError;
      expect(webErr.code).toBe('claim_expired');
      expect(webErr.statusCode).toBe(410);
      expect(webErr.manageUrl).toBe('https://demo.nuxie.app/manage');
      expect(webErr.retryAfterMs).toBe(2500);
      expect(webErr.isRetryable).toBe(false);
    }
  });
});

describe('client.diagnose()', () => {
  test('flags unconfigured and failed states with actionable hints and never throws', async () => {
    const { native, client } = harness();

    const before = await client.diagnose();
    expect(before.sdkVersion).toBe('0.15.0');
    expect(before.configured).toBe(false);
    expect(before.status).toBe('unconfigured');
    expect(before.distinctId).toBeNull();
    expect(before.featureCount).toBe(0);
    expect(before.lastError).toBeNull();
    expect(before.hints.some(h => h.includes('not configured'))).toBe(true);
    expect(Object.isFrozen(before)).toBe(true);

    native.module.configure = async () => {
      throw new Error('invalid api key');
    };
    await expect(client.configure(config)).rejects.toThrow('invalid api key');

    const failed = await client.diagnose();
    expect(failed.configured).toBe(false);
    expect(failed.status).toBe('failed');
    expect(failed.lastError?.message).toBe('invalid api key');
    expect(failed.hints.some(h => h.includes('configuration failed'))).toBe(true);
  });

  test('reports live identity, anonymous hint, feature counts, and recorded errors when configured', async () => {
    const { native, client } = harness();
    native.module.getIdentity = async () =>
      JSON.stringify({ distinctId: 'anon-123', anonymousId: 'anon-123', isIdentified: false });
    await client.configure(config);

    const anonDiag = await client.diagnose();
    expect(anonDiag.configured).toBe(true);
    expect(anonDiag.status).toBe('configured');
    expect(anonDiag.nativeVersion).toBe('0.15.0');
    expect(anonDiag.distinctId).toBe('anon-123');
    expect(anonDiag.isIdentified).toBe(false);
    expect(anonDiag.featureCount).toBe(0);
    expect(anonDiag.hints.some(h => h.includes('anonymous'))).toBe(true);
    expect(anonDiag.hints.some(h => h.includes('unknown'))).toBe(true);

    native.module.getIdentity = async () =>
      JSON.stringify({ distinctId: 'user-42', anonymousId: 'anon-123', isIdentified: true });
    await client.identify('user-42');
    native.snapshot({ ...empty, revision: '2', state: 'ready', all: { premium: premiumMeter, a: aMeter } });

    const healthy = await client.diagnose();
    expect(healthy.distinctId).toBe('user-42');
    expect(healthy.isIdentified).toBe(true);
    expect(healthy.featureState).toBe('ready');
    expect(healthy.featureCount).toBe(2);
    expect(healthy.lastError).toBeNull();
    expect(healthy.hints).toEqual([]);

    // Listener error gets recorded in lastError and surfaced in hints.
    client.onFeatureChange(() => {
      throw new Error('listener boom');
    });
    native.emit('featureChange', { featureId: 'premium', oldValue: null, newValue: premiumMeter });
    const withErr = await client.diagnose();
    expect(withErr.lastError?.message).toBe('listener boom');
    expect(withErr.hints.some(h => h.includes('listener boom'))).toBe(true);
  });
});

describe('Host-App Preview Session APIs', () => {
  test('canHandlePreviewUrl works before configure and rejects empty or non-preview URLs', async () => {
    const { native, client } = harness();
    expect(await client.canHandlePreviewUrl('stillwater://nuxie-preview?token=bs_abc123')).toBe(true);
    expect(await client.canHandlePreviewUrl('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_abc123')).toBe(true);
    expect(await client.canHandlePreviewUrl('https://acme.nuxie.app/home')).toBe(false);
    expect(await client.canHandlePreviewUrl('   ')).toBe(false);
    expect(native.calls.filter(c => c.method === 'canHandlePreviewUrl')).toHaveLength(3);
  });

  test('handleDeepLink, startPreviewSession, resetPreviewSession, exitPreviewSession, and native events synchronize preview state', async () => {
    const { native, client } = harness();
    await client.configure(config);
    expect(client.getPreviewSessionState()).toEqual({ status: 'inactive' });

    const observed: Array<string> = [];
    const off = client.onPreviewSessionStateChanged(state => {
      observed.push(
        state.status === 'active'
          ? `active:${state.session.namespace}`
          : state.status === 'ended'
            ? `ended:${state.reason}`
            : 'inactive',
      );
    });

    const deepLinkResult = await client.handleDeepLink('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_123');
    expect(deepLinkResult?.kind).toBe('preview');
    expect(client.getPreviewSessionState().status).toBe('active');
    expect(Object.isFrozen(client.getPreviewSessionState())).toBe(true);

    // Identical native state event does not double-notify listeners
    native.emit('previewSessionState', { status: 'active', session: samplePreviewSession() });
    expect(observed).toEqual(['active:ps:ps_123_g1']);

    const resetSession = await client.resetPreviewSession(false);
    expect(resetSession.stateGeneration).toBe(2);
    expect(resetSession.clockOffsetSecs).toBe(86_400);
    expect(JSON.parse(String(native.calls.at(-1)?.args[1]))).toEqual({ resetClock: false });

    const started = await client.startPreviewSession('bs_manual_token', { deviceName: 'QA Pixel' });
    expect(started.deviceName).toBe('QA Pixel');
    expect(JSON.parse(String(native.calls.at(-1)?.args[2]))).toEqual({ deviceName: 'QA Pixel' });

    native.emit('previewSessionState', {
      status: 'ended',
      session: started,
      reason: 'draft_published',
      message: 'The previewed Draft has been published.',
    });
    const endedState = client.getPreviewSessionState();
    expect(endedState.status).toBe('ended');
    if (endedState.status === 'ended') {
      expect(endedState.reason).toBe('draft_published');
      expect(endedState.message).toContain('published');
    }

    await client.exitPreviewSession();
    expect(client.getPreviewSessionState()).toEqual({ status: 'inactive' });
    expect(observed).toEqual([
      'active:ps:ps_123_g1',
      'active:ps:ps_123_g2',
      'active:ps:ps_123_g1',
      'ended:draft_published',
      'inactive',
    ]);

    off();
    await client.shutdown();
    expect(client.getPreviewSessionState()).toEqual({ status: 'inactive' });
  });

  test('validates preview inputs and rejects invalid arguments before calling native', async () => {
    const { native, client } = harness();
    await expect(client.configure({ ...config, previewMode: 'bogus' as 'automatic' })).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.configure({ ...config, previewUrlScheme: '   ' })).rejects.toMatchObject({ code: 'invalidArgument' });
    await client.configure(config);
    await expect(client.startPreviewSession('   ')).rejects.toMatchObject({ code: 'invalidArgument' });
    await expect(client.resetPreviewSession('yes' as unknown as boolean)).rejects.toMatchObject({ code: 'invalidArgument' });
    expect(native.calls.filter(c => c.method === 'startPreviewSession' || c.method === 'resetPreviewSession')).toHaveLength(0);
  });

  test('fences initial preview state behind newer native event emitted during configure', async () => {
    const { native, client } = harness();
    const configure = native.module.configure;
    native.module.configure = async input => {
      const response = await configure(input);
      native.emit('previewSessionState', { status: 'active', session: samplePreviewSession() });
      return response;
    };
    await client.configure(config);
    expect(client.getPreviewSessionState().status).toBe('active');
  });

  test('rebases feature ordering and customer identity across preview runtime transitions and preserves newer native preview events', async () => {
    const { native, client } = harness();
    await client.configure(config);
    native.snapshot({ state: 'ready', identityGeneration: '3', revision: '5', all: { premium: premiumMeter } });
    expect(client.getFeatures().all.premium).toEqual(premiumMeter);

    // Entering preview clears production features and lets lower identityGeneration snapshots apply.
    native.emit('previewSessionState', {
      status: 'active',
      session: samplePreviewSession(),
      isIdentified: false,
      distinctId: 'anon_preview',
    });
    expect(client.getFeatures().state).toBe('unknown');
    expect(client.getFeatures().all).toEqual({});
    native.snapshot({ state: 'ready', identityGeneration: '1', revision: '1', all: { a: aMeter } });
    expect(client.getFeatures().all.a).toEqual(aMeter);

    // Identifying in preview and exiting back to an anonymous production runtime resets knownIdentifiedId
    // so a subsequent production first sign-in does not falsely fence web-claim callbacks.
    await client.identify('qa_user');
    native.emit('previewSessionState', {
      status: 'inactive',
      isIdentified: false,
      distinctId: 'anon_prod',
    });
    expect(client.getFeatures().state).toBe('unknown');
    native.snapshot({ state: 'ready', identityGeneration: '2', revision: '1', all: {} });
    const claims: unknown[] = [];
    client.onWebClaimRedeemed(v => claims.push(v));
    await client.identify('prod_user');
    native.emit('webClaimRedeemed', {
      status: 'redeemed',
      outcome: 'same_person',
      kind: 'web_claim',
      isWebSessionReturn: false,
      personId: 'person_prod',
      verifiedEmail: null,
      stripeCustomerId: null,
      entitlements: {},
      features: {},
      customerProperties: {},
      webContext: null,
      authoredExperienceId: null,
      returnRoute: null,
      returnParams: null,
      returnMode: null,
      persistedState: null,
      sessionId: null,
      cancelled: false,
      identityGeneration: '2',
    });
    expect(claims).toHaveLength(1);

    // Command replies must not clobber a newer native preview event emitted while in flight.
    const newerSession = samplePreviewSession({ pushSeq: 4, lastPushedExperienceId: 'exp_live_push' });
    native.module.resetPreviewSession = async () => {
      native.emit('previewSessionState', { status: 'active', session: newerSession, isIdentified: false, distinctId: 'anon' });
      return JSON.stringify(samplePreviewSession({ stateGeneration: 2, pushSeq: 0, lastPushedExperienceId: null }));
    };
    await client.resetPreviewSession(true);
    const current = client.getPreviewSessionState();
    expect(current.status).toBe('active');
    if (current.status === 'active') {
      expect(current.session.pushSeq).toBe(4);
      expect(current.session.lastPushedExperienceId).toBe('exp_live_push');
    }

    // In-flight reset from production must not reinstate minClaimGeneration after entering preview.
    native.emit('previewSessionState', { status: 'inactive', isIdentified: true, distinctId: 'prod_user' });
    native.snapshot({ state: 'ready', identityGeneration: '4', revision: '1', all: {} });
    const resetGate = deferred<void>();
    native.module.reset = () => resetGate.promise;
    const inflightReset = client.reset();
    native.emit('previewSessionState', { status: 'active', session: samplePreviewSession({ sessionId: 'ps_new' }), isIdentified: false, distinctId: 'anon_preview' });
    native.snapshot({ state: 'ready', identityGeneration: '1', revision: '1', all: {} });
    resetGate.resolve(undefined);
    await inflightReset;
    const previewClaims: unknown[] = [];
    client.onWebClaimRedeemed(v => previewClaims.push(v));
    native.emit('webClaimRedeemed', {
      status: 'redeemed',
      outcome: 'same_person',
      kind: 'web_claim',
      isWebSessionReturn: false,
      personId: 'person_preview',
      verifiedEmail: null,
      stripeCustomerId: null,
      entitlements: {},
      features: {},
      customerProperties: {},
      webContext: null,
      authoredExperienceId: null,
      returnRoute: null,
      returnParams: null,
      returnMode: null,
      persistedState: null,
      sessionId: null,
      cancelled: false,
      identityGeneration: '1',
    });
    expect(previewClaims).toHaveLength(1);

    // Promise-first exit followed by authoritative native identity hint reconciles knownIdentifiedId.
    await client.exitPreviewSession();
    native.emit('previewSessionState', { status: 'inactive', isIdentified: true, distinctId: 'existing_prod_user' });
    native.snapshot({ state: 'ready', identityGeneration: '2', revision: '1', all: {} });
    const switchClaims: unknown[] = [];
    client.onWebClaimRedeemed(v => switchClaims.push(v));
    await client.identify('other_prod_user');
    // Stale generation 2 claim must be fenced until generation 3 arrives.
    native.emit('webClaimRedeemed', {
      status: 'redeemed',
      outcome: 'same_person',
      kind: 'web_claim',
      isWebSessionReturn: false,
      personId: 'person_old',
      verifiedEmail: null,
      stripeCustomerId: null,
      entitlements: {},
      features: {},
      customerProperties: {},
      webContext: null,
      authoredExperienceId: null,
      returnRoute: null,
      returnParams: null,
      returnMode: null,
      persistedState: null,
      sessionId: null,
      cancelled: false,
      identityGeneration: '2',
    });
    expect(switchClaims).toHaveLength(0);

    // Ended preview suppresses any subsequent feature snapshots fail-closed.
    native.emit('previewSessionState', {
      status: 'ended',
      session: samplePreviewSession(),
      reason: 'revoked',
      message: 'This preview session was revoked.',
      isIdentified: false,
      distinctId: 'anon',
    });
    native.snapshot({ state: 'ready', identityGeneration: '1', revision: '2', all: { a: aMeter } });
    expect(client.getFeatures().state).toBe('unknown');
    expect(client.getFeatures().all).toEqual({});
  });

  test('fences configure response snapshot and identity behind newer preview events during configure', async () => {
    const { native, client } = harness();
    native.module.configure = async input => {
      const attached = JSON.parse(input).session as string;
      native.emit('previewSessionState', {
        status: 'active',
        session: samplePreviewSession(),
        isIdentified: false,
        distinctId: 'anon_preview',
      }, attached);
      native.emit('features', {
        state: 'ready',
        identityGeneration: '1',
        revision: '1',
        all: { a: aMeter },
      }, attached);
      return JSON.stringify({
        contract: 4,
        session: attached,
        nativeVersion: '0.15.0',
        isIdentified: true,
        distinctId: 'stale_prod_user',
        snapshot: { state: 'ready', identityGeneration: '4', revision: '9', all: { premium: premiumMeter } },
        previewState: { status: 'inactive' },
      });
    };
    await client.configure(config);
    expect(client.getPreviewSessionState().status).toBe('active');
    expect(client.getFeatures().all).toEqual({ a: aMeter });
    expect(client.getFeatures().identityGeneration).toBe('1');
  });

  test('initializes identity from initial inactive preview event and reconciles promise-first identity and generation hints across account switches', async () => {
    const { native, client } = harness();
    const baseConfigure = native.module.configure;
    const claimPayload = (personId: string, identityGeneration: string) => ({
      status: 'redeemed',
      outcome: 'same_person',
      kind: 'web_claim',
      isWebSessionReturn: false,
      personId,
      verifiedEmail: null,
      stripeCustomerId: null,
      entitlements: {},
      features: {},
      customerProperties: {},
      webContext: null,
      authoredExperienceId: null,
      returnRoute: null,
      returnParams: null,
      returnMode: null,
      persistedState: null,
      sessionId: null,
      cancelled: false,
      identityGeneration,
    });
    native.module.configure = async input => {
      const raw = await baseConfigure(input);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const attached = parsed.session as string;
      native.emit('previewSessionState', {
        status: 'inactive',
        isIdentified: true,
        distinctId: 'returning_user_a',
      }, attached);
      return JSON.stringify({
        ...parsed,
        isIdentified: true,
        distinctId: 'returning_user_a',
        snapshot: { state: 'ready', identityGeneration: '2', revision: '1', all: { premium: premiumMeter } },
        previewState: { status: 'inactive' },
      });
    };
    await client.configure(config);
    expect(client.getFeatures().all).toEqual({ premium: premiumMeter });

    // 1. Initial inactive event initialized knownIdentifiedId='returning_user_a'; switching to 'user_b'
    //    drops stale gen-2 claims and delivers current gen-3 claims.
    const claims: Array<{ personId: string }> = [];
    client.onWebClaimRedeemed(v => claims.push({ personId: v.personId }));
    await client.identify('user_b');
    native.emit('webClaimRedeemed', claimPayload('p_old_a', '2'));
    expect(claims).toEqual([]);
    native.emit('webClaimRedeemed', claimPayload('p_user_b', '3'));
    expect(claims).toEqual([{ personId: 'p_user_b' }]);
    claims.length = 0;

    // 2. Promise-first exit followed immediately by identify('user_c') while native emits
    //    previewSessionState(inactive, 'user_b') THEN the restored gen-3 Production snapshot
    //    before identify('user_c') resolves (exact Android bridge ordering):
    await client.startPreviewSession('bs_1');
    await client.exitPreviewSession();
    const idGate = deferred<void>();
    const baseIdentify = native.module.identify;
    native.module.identify = () => idGate.promise;
    const switchPromise = client.identify('user_c');
    native.emit('previewSessionState', {
      status: 'inactive',
      isIdentified: true,
      distinctId: 'user_b',
    });
    native.snapshot({ state: 'ready', identityGeneration: '3', revision: '1', all: {} });
    idGate.resolve(undefined);
    await switchPromise;
    native.module.identify = baseIdentify;
    // Stale gen-3 claim for user_b MUST be fenced; gen-4 claim for user_c MUST be delivered.
    native.emit('webClaimRedeemed', claimPayload('p_old_b', '3'));
    expect(claims).toEqual([]);
    native.emit('webClaimRedeemed', claimPayload('p_user_c', '4'));
    expect(claims).toEqual([{ personId: 'p_user_c' }]);
    claims.length = 0;

    // 3. Promise-first exit -> identify('user_d') completes BEFORE delayed inactive event
    //    carrying 'user_c' arrives: delayed hint must NOT overwrite 'user_d', so switching
    //    back to 'user_c' fences stale 'user_d' claims.
    await client.startPreviewSession('bs_2');
    await client.exitPreviewSession();
    native.snapshot({ state: 'ready', identityGeneration: '5', revision: '1', all: {} });
    await client.identify('user_d');
    native.emit('previewSessionState', {
      status: 'inactive',
      isIdentified: true,
      distinctId: 'user_c',
      identityGeneration: '4',
    });
    native.snapshot({ state: 'ready', identityGeneration: '6', revision: '1', all: {} });
    await client.identify('user_c');
    native.emit('webClaimRedeemed', claimPayload('p_old_d', '6'));
    expect(claims).toEqual([]);
    native.emit('webClaimRedeemed', claimPayload('p_user_c_new', '7'));
    expect(claims).toEqual([{ personId: 'p_user_c_new' }]);
  });
});
