import { describe, expect, test } from 'bun:test';
import { createStandaloneNux } from '../src/nux';
import {
  NuxCallResult,
  NuxSource,
  NuxStoreConfig,
  NuxStoreError,
  NuxTrustPolicy,
  NuxValue,
  decodeNuxValueMap,
  encodeNuxValueMap,
  serializeNuxSource,
  validateTrustPolicy,
} from '../src/nux-types';
import { fixture } from './native-fixture';

describe('standalone Nux models', () => {
  test('serializes all four trust tiers and validates signed invariants', () => {
    expect(validateTrustPolicy(NuxTrustPolicy.appBundle())).toEqual({ kind: 'app_bundle' });
    expect(validateTrustPolicy(NuxTrustPolicy.development({ allowLoopbackHttp: false }))).toEqual({
      kind: 'development',
      allowLoopbackHttp: false,
    });
    expect(validateTrustPolicy(NuxTrustPolicy.unsignedRemoteUnsafe())).toEqual({
      kind: 'unsigned_remote_unsafe',
    });
    expect(
      validateTrustPolicy(
        NuxTrustPolicy.signed({
          publicKeys: [{ id: 'prod-1', key: 'nuxpub1:AAAA' }],
          bundleId: 'com.acme.onboarding',
          minimumVersion: 3,
          enforceMonotonicVersion: true,
          watermarkStoragePath: '/tmp/wm.json',
          antiRollbackTrustDomain: 'acme',
        }),
      ),
    ).toEqual({
      kind: 'signed',
      publicKeys: [{ id: 'prod-1', key: 'nuxpub1:AAAA' }],
      bundleId: 'com.acme.onboarding',
      minimumVersion: 3,
      enforceExpiration: true,
      clockSkewToleranceMs: 300_000,
      enforceMonotonicVersion: true,
      watermarkStoragePath: '/tmp/wm.json',
      antiRollbackTrustDomain: 'acme',
    });

    expect(() => validateTrustPolicy(NuxTrustPolicy.signed({ publicKeys: [], bundleId: 'a' }))).toThrow();
    expect(() =>
      validateTrustPolicy(NuxTrustPolicy.signed({ publicKeys: [{ key: 'nuxpub1:AAAA' }], bundleId: '   ' })),
    ).toThrow();
    expect(() =>
      validateTrustPolicy(
        NuxTrustPolicy.signed({ publicKeys: [{ key: 'nuxpub1:AAAA' }], bundleId: 'a', minimumVersion: 0 }),
      ),
    ).toThrow();
  });

  test('serializes appBundle, directory, archive, and remote NuxSource variants', () => {
    expect(serializeNuxSource(NuxSource.appBundle('welcome.nux'))).toEqual({
      kind: 'app_bundle',
      name: 'welcome.nux',
      trust: { kind: 'app_bundle' },
    });
    expect(serializeNuxSource(NuxSource.directory('/tmp/bundle'))).toEqual({
      kind: 'directory',
      path: '/tmp/bundle',
      trust: { kind: 'development', allowLoopbackHttp: true },
    });
    expect(serializeNuxSource(NuxSource.archive('/tmp/bundle.nux', NuxTrustPolicy.development()))).toEqual({
      kind: 'archive',
      path: '/tmp/bundle.nux',
      trust: { kind: 'development', allowLoopbackHttp: true },
    });
    expect(
      serializeNuxSource(
        NuxSource.remote(
          'https://cdn.example.com/welcome.nux',
          NuxTrustPolicy.signed({ publicKeys: [{ key: 'nuxpub1:AAAA' }], bundleId: 'welcome' }),
          'network_first_with_fallback',
        ),
      ).cachePolicy,
    ).toBe('network_first_with_fallback');
    expect(() => serializeNuxSource(NuxSource.remote('file:///tmp/a.nux', NuxTrustPolicy.development()))).toThrow();
  });

  test('round-trips recursive NuxValue maps losslessly', () => {
    const input = {
      nothing: NuxValue.null(),
      flag: NuxValue.bool(true),
      count: NuxValue.number(12.5),
      name: NuxValue.string('Levi'),
      delay: NuxValue.durationMilliseconds(1500),
      at: NuxValue.momentMilliseconds(1735689600000),
      nested: NuxValue.fromObject({
        items: [1, 'two', new Date(2000)],
      }),
    };
    const roundTripped = decodeNuxValueMap(JSON.parse(JSON.stringify(encodeNuxValueMap(input))));
    expect(roundTripped).toEqual(input);
    expect(() => NuxValue.number(Number.NaN)).toThrow();
  });
});

describe('standalone Nux zero-cloud runtime', () => {
  test('preload, present, reactive updates, and dismiss work with zero configure() calls', async () => {
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));

    await nux.preload(NuxSource.appBundle('intro.nux'));
    expect(native.calls.some(c => c.method === 'configure')).toBe(false);
    expect(native.calls[0]?.method).toBe('nuxPreload');

    const outcomes: unknown[] = [];
    const handle = await nux.present(NuxSource.appBundle('intro.nux'), {
      resources: { step: NuxValue.number(1) },
      colorScheme: 'dark',
      onOutcome: outcome => outcomes.push(outcome),
    });

    await handle.setResource('step', NuxValue.number(2));
    await handle.setColorScheme('light');
    await handle.dismiss('done');

    native.emitStandalone('nuxOutcome', {
      sessionId: handle.sessionId,
      kind: 'dismissed',
      reason: 'done',
    });

    const terminal = await handle.onOutcome;
    expect(terminal).toEqual({ kind: 'dismissed', reason: 'done' });
    expect(outcomes).toEqual([terminal]);
    expect(handle.outcome).toEqual(terminal);
    expect(native.calls.some(c => c.method === 'configure')).toBe(false);
  });

  test('dispatches library-qualified extern handlers and custom NuxStoreDelegate', async () => {
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'android' }));

    const handle = await nux.present(NuxSource.appBundle('paywall.nux'), {
      store: NuxStoreConfig.custom({
        async product(id) {
          if (id === 'offline') throw NuxStoreError.offline('Offline');
          return id === 'pro' ? { id: 'pro', title: 'Pro', price: '$9.99', period: 'month', owned: false } : null;
        },
        async has(id) {
          return id === 'owned_sku';
        },
        async purchase(productId) {
          return productId === 'pro' ? 'completed' : 'canceled';
        },
        async restore() {
          return 'completed';
        },
      }),
      sendHandlers: {
        'acme/events::track': () => NuxCallResult.ok(),
      },
      sourceHandlers: {
        'acme/account::profile': call =>
          NuxCallResult.fields([call.arguments.id ?? NuxValue.null(), NuxValue.string('active')]),
        boom: () => {
          throw new Error('boom');
        },
      },
    });

    native.emitStandalone('nuxExternCall', {
      requestId: 'ext-1',
      sessionId: handle.sessionId,
      kind: 'send',
      library: 'acme/events',
      name: 'track',
      awaited: false,
      arguments: { screen: NuxValue.string('paywall') },
    });
    native.emitStandalone('nuxExternCall', {
      requestId: 'ext-2',
      sessionId: handle.sessionId,
      kind: 'source',
      library: 'acme/account',
      name: 'profile',
      awaited: true,
      arguments: { id: NuxValue.string('u_1') },
    });
    native.emitStandalone('nuxExternCall', {
      requestId: 'ext-3',
      sessionId: handle.sessionId,
      kind: 'source',
      name: 'boom',
      awaited: true,
      arguments: {},
    });
    native.emitStandalone('nuxExternCall', {
      requestId: 'ext-4',
      sessionId: handle.sessionId,
      kind: 'source',
      library: 'unknown/lib',
      name: 'missing',
      awaited: true,
      arguments: {},
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'st-1',
      sessionId: handle.sessionId,
      operation: 'product',
      productId: 'pro',
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'st-2',
      sessionId: handle.sessionId,
      operation: 'product',
      productId: 'offline',
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'st-3',
      sessionId: handle.sessionId,
      operation: 'has',
      productId: 'owned_sku',
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'st-4',
      sessionId: handle.sessionId,
      operation: 'purchase',
      productId: 'pro',
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'st-5',
      sessionId: handle.sessionId,
      operation: 'restore',
    });

    await new Promise(resolve => setTimeout(resolve, 10));

    const externReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxExternCall')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(externReplies.get('ext-1')).toEqual({ kind: 'ok' });
    expect(externReplies.get('ext-2')).toEqual({
      kind: 'fields',
      fields: [
        { t: 'string', v: 'u_1' },
        { t: 'string', v: 'active' },
      ],
    });
    expect(externReplies.get('ext-3')?.reason).toBe('handler_exception');
    expect(externReplies.get('ext-4')?.code).toBe('refused');

    const productReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxStoreProduct')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(productReplies.get('st-1')?.product?.id).toBe('pro');
    expect(productReplies.get('st-2')?.errorCode).toBe('offline');

    const hasReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxStoreHas')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(hasReplies.get('st-3')?.owned).toBe(true);

    const statusReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxStoreStatus')
        .map(c => [c.args[0] as string, c.args[1] as string]),
    );
    expect(statusReplies.get('st-4')).toBe('completed');
    expect(statusReplies.get('st-5')).toBe('completed');

    native.emitStandalone('nuxOutcome', { sessionId: handle.sessionId, kind: 'exited' });
    expect(await handle.onOutcome).toEqual({ kind: 'exited' });
  });

  test('rejects inline_only on modal present and handles draining sends, expired store requests, and invalid extern results', async () => {
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'android' }));

    await expect(
      nux.present(NuxSource.appBundle('inline.nux'), { presentationMode: 'inline_only' }),
    ).rejects.toThrow(/inline_only/);

    let purchaseCalls = 0;
    const seenSends: string[] = [];
    const handle = await nux.present(NuxSource.appBundle('finish.nux'), {
      store: NuxStoreConfig.custom({
        async product() {
          return null;
        },
        async purchase() {
          purchaseCalls += 1;
          return 'completed';
        },
        async restore() {
          return 'completed';
        },
      }),
      sendHandlers: {
        'acme::done': call => {
          seenSends.push(call.name);
          return NuxCallResult.ok();
        },
      },
      sourceHandlers: {
        bad_shape: () => ({ kind: 'ok', value: { t: 'number', v: Number.NaN } } as unknown as ReturnType<typeof NuxCallResult.ok>),
      },
    });

    // Expired store request does not start checkout.
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'expired-purchase',
      sessionId: handle.sessionId,
      operation: 'purchase',
      productId: 'pro',
      expiresAtMs: Date.now() - 1_000,
    });

    // Unencodable extern result returns structured shape failure.
    native.emitStandalone('nuxExternCall', {
      requestId: 'bad-shape-1',
      sessionId: handle.sessionId,
      kind: 'source',
      name: 'bad_shape',
      awaited: true,
      arguments: {},
    });

    // Outcome followed by late fire-and-forget send vs late source.
    native.emitStandalone('nuxOutcome', { sessionId: handle.sessionId, kind: 'exited' });
    expect(await handle.onOutcome).toEqual({ kind: 'exited' });

    native.emitStandalone('nuxExternCall', {
      requestId: 'late-send',
      sessionId: handle.sessionId,
      kind: 'send',
      library: 'acme',
      name: 'done',
      awaited: false,
      arguments: {},
    });
    native.emitStandalone('nuxExternCall', {
      requestId: 'late-source',
      sessionId: handle.sessionId,
      kind: 'source',
      library: 'acme',
      name: 'done',
      awaited: true,
      arguments: {},
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    const replies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxExternCall')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(purchaseCalls).toBe(0);
    expect(replies.get('bad-shape-1')?.code).toBe('shape');
    expect(seenSends).toEqual(['done']);
    expect(replies.get('late-send')?.kind).toBe('ok');
    expect(replies.get('late-source')?.reason).toBe('session_closed');
  });

  test('isolates multiple standalone runtimes, preserves __proto__ fields, rejects nonfinite clock skew, and handles unknown extern result kinds', async () => {
    const native = fixture();
    const nuxA = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));
    const nuxB = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));

    // Nonfinite clockSkewToleranceMs rejected.
    expect(() =>
      validateTrustPolicy(
        NuxTrustPolicy.signed({
          publicKeys: [{ key: 'nuxpub1:AAAA' }],
          bundleId: 'com.acme.app',
          clockSkewToleranceMs: Number.NaN,
        }),
      ),
    ).toThrow();
    expect(() =>
      validateTrustPolicy(
        NuxTrustPolicy.signed({
          publicKeys: [{ key: 'nuxpub1:AAAA' }],
          bundleId: 'com.acme.app',
          clockSkewToleranceMs: Number.POSITIVE_INFINITY,
        }),
      ),
    ).toThrow();

    // Special field name "__proto__" round-trips losslessly.
    const protoMap = Object.defineProperty({}, '__proto__', {
      value: NuxValue.string('safe'),
      enumerable: true,
      configurable: true,
      writable: true,
    }) as Record<string, NuxValue>;
    const encodedMap = encodeNuxValueMap(protoMap);
    expect(JSON.stringify(encodedMap)).toBe('{"__proto__":{"t":"string","v":"safe"}}');
    const decodedMap = decodeNuxValueMap(JSON.parse(JSON.stringify(encodedMap)));
    expect(Object.prototype.hasOwnProperty.call(decodedMap, '__proto__')).toBe(true);
    expect(decodedMap['__proto__']).toEqual(NuxValue.string('safe'));

    // Multi-runtime isolation: nuxA does not answer nuxB's store or extern calls.
    await nuxA.present(NuxSource.appBundle('a.nux'));
    const handleB = await nuxB.present(NuxSource.appBundle('b.nux'), {
      store: NuxStoreConfig.custom({
        async product() {
          return null;
        },
        async purchase() {
          await new Promise(resolve => setTimeout(resolve, 10));
          return 'completed';
        },
        async restore() {
          return 'completed';
        },
      }),
      sourceHandlers: {
        bogus_kind: () => ({ kind: 'bogus' } as unknown as ReturnType<typeof NuxCallResult.ok>),
      },
    });

    native.emitStandalone('nuxStoreRequest', {
      requestId: 'multi-purchase',
      sessionId: handleB.sessionId,
      operation: 'purchase',
      productId: 'pro',
    });
    native.emitStandalone('nuxExternCall', {
      requestId: 'bogus-1',
      sessionId: handleB.sessionId,
      kind: 'source',
      name: 'bogus_kind',
      awaited: true,
      arguments: {},
    });

    // Inline dispose after outcome preserves late fire-and-forget send.
    const inlineSends: string[] = [];
    const inlineReg = await nuxB._registerInlineSession(NuxSource.appBundle('inline.nux'), {
      sendHandlers: {
        final_ping: () => {
          inlineSends.push('ok');
          return NuxCallResult.ok();
        },
      },
    });
    expect(native.calls.some(c => c.method === 'nuxRegisterInlineSession' && c.args[0] === inlineReg.sessionId)).toBe(true);
    native.emitStandalone('nuxOutcome', { sessionId: inlineReg.sessionId, kind: 'exited' });
    await nuxB._disposeInlineSession(inlineReg.sessionId);
    native.emitStandalone('nuxExternCall', {
      requestId: 'inline-late-send',
      sessionId: inlineReg.sessionId,
      kind: 'send',
      name: 'final_ping',
      awaited: false,
      arguments: {},
    });

    await new Promise(resolve => setTimeout(resolve, 25));

    const purchaseReplies = native.calls
      .filter(c => c.method === 'completeNuxStoreStatus' && c.args[0] === 'multi-purchase')
      .map(c => c.args[1]);
    expect(purchaseReplies).toEqual(['completed']);

    const externReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxExternCall')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(externReplies.get('bogus-1')?.code).toBe('shape');
    expect(inlineSends).toEqual(['ok']);
    expect(externReplies.get('inline-late-send')?.kind).toBe('ok');
  });

  test('fallback and native NuxView files share .tsx extension for Metro platform resolution', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcDir = path.resolve(import.meta.dir, '../src');
    expect(fs.existsSync(path.join(srcDir, 'nux-view.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(srcDir, 'nux-view.native.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(srcDir, 'nux-view.ts'))).toBe(false);
  });

  test('rejects unsafe integers, handles BigInt metadata on store products, and rejects inline registration on binding failure', async () => {
    expect(() => NuxValue.durationMilliseconds(1e20)).toThrow();
    expect(() => NuxValue.momentMilliseconds(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() =>
      validateTrustPolicy(
        NuxTrustPolicy.signed({
          publicKeys: [{ key: 'nuxpub1:AAAA' }],
          bundleId: 'com.acme.app',
          minimumVersion: 1e20,
        }),
      ),
    ).toThrow();

    // Binding failure prevents inline registration cleanly.
    const brokenNux = createStandaloneNux(async () => {
      throw new Error('native module unavailable');
    });
    await expect(brokenNux._registerInlineSession(NuxSource.appBundle('broken.nux'), {})).rejects.toThrow(
      /native module unavailable/,
    );

    // Store product with extra BigInt provider metadata serializes declared fields cleanly;
    // invalid product shape replies with a structured error rather than hanging.
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));
    const handle = await nux.present(NuxSource.appBundle('store.nux'), {
      store: NuxStoreConfig.custom({
        async product(id) {
          if (id === 'with_bigint') {
            return {
              id: 'pro',
              title: 'Pro',
              price: '$9.99',
              period: 'month',
              owned: false,
              micros: 9990000n,
            } as unknown as { id: string; title: string; price: string };
          }
          return { id: 123 } as unknown as { id: string; title: string; price: string };
        },
        async purchase() {
          return 'completed';
        },
        async restore() {
          return 'completed';
        },
      }),
    });

    native.emitStandalone('nuxStoreRequest', {
      requestId: 'prod-bigint',
      sessionId: handle.sessionId,
      operation: 'product',
      productId: 'with_bigint',
    });
    native.emitStandalone('nuxStoreRequest', {
      requestId: 'prod-invalid',
      sessionId: handle.sessionId,
      operation: 'product',
      productId: 'invalid',
    });
    await new Promise(resolve => setTimeout(resolve, 15));

    const productReplies = new Map(
      native.calls
        .filter(c => c.method === 'completeNuxStoreProduct')
        .map(c => [c.args[0] as string, JSON.parse(c.args[1] as string)]),
    );
    expect(productReplies.get('prod-bigint')).toEqual({
      found: true,
      product: { id: 'pro', title: 'Pro', price: '$9.99', period: 'month', owned: false },
    });
    expect(productReplies.get('prod-invalid')?.found).toBe(false);
    expect(productReplies.get('prod-invalid')?.errorCode).toBe('other');
  });

  test('routes nuxIntrinsicSize events to inline session callbacks and ignores non-positive sizes', async () => {
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));
    const sizes: Array<{ width: number; height: number }> = [];

    const reg = await nux._registerInlineSession(NuxSource.appBundle('card.nux'), {
      onIntrinsicSizeChange: size => sizes.push(size),
    });

    native.emitStandalone('nuxIntrinsicSize', { sessionId: reg.sessionId, width: 0, height: 0 });
    native.emitStandalone('nuxIntrinsicSize', { sessionId: reg.sessionId, width: 320, height: 184.5 });
    native.emitStandalone('nuxIntrinsicSize', { sessionId: 'other-session', width: 500, height: 500 });
    native.emitStandalone('nuxOutcome', { sessionId: reg.sessionId, kind: 'exited' });
    // Post-outcome intrinsic sizes are ignored.
    native.emitStandalone('nuxIntrinsicSize', { sessionId: reg.sessionId, width: 400, height: 300 });

    expect(sizes).toEqual([{ width: 320, height: 184.5 }]);
  });
});
