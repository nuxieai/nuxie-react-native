import { describe, expect, test } from 'bun:test';
import { createClient } from '../src/client';
import { WebFunnelError } from '../src/errors';
import { config, deferred, empty, fixture, meter } from './native-fixture';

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
      expect(status.versions).toEqual({ wrapper: '0.11.0', native: '0.11.0', contract: 3 });
    }
    await expect(client.configure({ ...config, environment: 'development' })).rejects.toMatchObject({ code: 'alreadyConfigured' });
  });
  test('forwards experiencesEnabled, redactSensitiveData, and testStoreEnabled configuration options', async () => {
    const { native, client } = harness();
    await client.configure({ ...config, experiencesEnabled: false, redactSensitiveData: false, testStoreEnabled: true });
    const configured = JSON.parse(String(native.calls[0]?.args[0]));
    expect(configured.experiencesEnabled).toBe(false);
    expect(configured.redactSensitiveData).toBe(false);
    expect(configured.testStoreEnabled).toBe(true);
    expect(configured.contract).toBe(3);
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

describe('Web Funnel and Breakout APIs', () => {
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

  test('forwards webCheckoutRouting configuration option', async () => {
    const { native, client } = harness();
    await client.configure({ ...config, webCheckoutRouting: 'prefer_web_breakout' });
    const configured = JSON.parse(String(native.calls[0]?.args[0]));
    expect(configured.webCheckoutRouting).toBe('prefer_web_breakout');
  });

  test('handleDeepLink, handleIntent, redeemWebClaim, prepare/open/startWebBreakout round-trip cleanly', async () => {
    const { native, client } = harness();
    await client.configure(config);

    const noClaim = await client.handleDeepLink('https://demo.nuxie.app/home');
    expect(noClaim).toBeNull();

    const redeemed = await client.handleDeepLink('https://demo.nuxie.app/r/tok_abc');
    expect(redeemed?.status).toBe('redeemed');
    expect(redeemed?.isBreakoutReturn).toBe(false);
    expect(redeemed?.webContext?.quizAnswers).toEqual({ goal: 'focus', streak: 7, pro: true });
    expect(Object.isFrozen(redeemed)).toBe(true);

    expect(await client.handleIntent({ claimQueryParameter: 'claim' })).toBeNull();

    const breakoutClaim = await client.redeemWebClaim('tok_breakout_123');
    expect(breakoutClaim.isBreakoutReturn).toBe(true);
    expect(breakoutClaim.breakoutId).toBe('brk_123');

    const prepared = await client.prepareWebBreakout({
      experienceId: 'exp_paywall',
      productId: 'price_yearly',
      screenState: { plan: 'yearly', discount: 40, annual: true },
      customerEmail: 'alice@example.com',
    });
    expect(prepared).toEqual({
      breakoutId: 'brk_123',
      entryUrl: 'https://demo.nuxie.app/b/brk_entry_123',
      expiresAtMs: 1_800_000_600_000,
    });
    await client.openWebBreakout(prepared);
    const started = await client.startWebBreakout({ experienceId: 'exp_paywall', productId: 'price_yearly' });
    expect(started.breakoutId).toBe('brk_456');

    const received: unknown[] = [];
    const off = client.onWebClaimRedeemed(value => received.push(value));
    native.emit('webClaimRedeemed', breakoutClaim);
    expect(received).toEqual([breakoutClaim]);
    native.emit('features', { state: 'ready', identityGeneration: '2', revision: '1', all: {} });
    // Stale identity generation (< 2) is dropped
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '1' });
    expect(received).toHaveLength(1);
    // Current identity generation is delivered
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '2' });
    expect(received).toHaveLength(2);
    // Suppressed while identify is in flight
    let releaseIdentify!: () => void;
    native.module.identify = () => new Promise<void>(resolve => { releaseIdentify = resolve; });
    const pendingIdentify = client.identify('user_2');
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '2' });
    expect(received).toHaveLength(2);
    releaseIdentify();
    await pendingIdentify;
    // Still dropped AFTER identify resolves until features.identityGeneration advances (async Android queue)
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '2' });
    expect(received).toHaveLength(2);
    // Delivered once generation advances to 3
    native.emit('features', { state: 'ready', identityGeneration: '3', revision: '1', all: {} });
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '3' });
    expect(received).toHaveLength(3);
    off();
    native.emit('webClaimRedeemed', { ...breakoutClaim, identityGeneration: '3' });
    expect(received).toHaveLength(3);

    // Same-customer property-only identify does not abort an in-flight startWebBreakout
    let releaseStart!: (value: string) => void;
    native.module.startWebBreakout = () => new Promise<string>(resolve => { releaseStart = resolve; });
    native.module.identify = async () => undefined;
    const inflightStart = client.startWebBreakout({ experienceId: 'exp_paywall', productId: 'price_yearly' });
    await client.identify('user_2', { properties: { plan: 'pro' } });
    releaseStart(JSON.stringify({ breakoutId: 'brk_same_user', entryUrl: 'https://demo.nuxie.app/b/brk_same_user', expiresAtMs: 1_800_000_900_000 }));
    expect((await inflightStart).breakoutId).toBe('brk_same_user');

    // Rejected WebFunnelError from previous customer becomes staleOperation after customer switch
    let rejectClaim!: (error: Error) => void;
    native.module.redeemWebClaim = () => new Promise<string>((_resolve, reject) => { rejectClaim = reject; });
    const inflightClaim = client.redeemWebClaim('abcdefghijklmnop');
    await client.identify('user_3');
    const oldErr = new Error('Claim expired') as Error & { code?: string; userInfo?: Record<string, unknown> };
    oldErr.code = 'claim_expired';
    oldErr.userInfo = { isWebFunnelError: true, code: 'claim_expired', message: 'Claim expired', statusCode: 410, manageUrl: 'https://demo.nuxie.app/manage', isRetryable: false };
    rejectClaim(oldErr);
    await expect(inflightClaim).rejects.toMatchObject({ code: 'staleOperation' });

    // Non-plain screenState maps (e.g., Map) are rejected
    await expect(client.prepareWebBreakout({
      experienceId: 'exp_paywall',
      productId: 'price_yearly',
      screenState: new Map([['plan', 'yearly']]) as unknown as Record<string, string>,
    })).rejects.toMatchObject({ code: 'invalidArgument' });
  });

  test('maps structured native WebFunnelError userInfo to WebFunnelError instance', async () => {
    const { native, client } = harness();
    await client.configure(config);
    native.module.redeemWebClaim = async () => {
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
      await client.redeemWebClaim('tok_expired');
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
