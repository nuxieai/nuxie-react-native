import { expect, test } from 'bun:test';
import React, { StrictMode } from 'react';
import { act, create } from 'react-test-renderer';
import type { ReactTestRenderer } from 'react-test-renderer';
import {
  NuxieProvider,
  useFeature,
  useNuxieFeatureChange,
  useNuxiePreviewSession,
  useNuxieWebClaim,
  useNuxieWebClaimFailed,
  usePreviewSession,
} from '../src/react-context';
import type { NuxieLinkingAdapter } from '../src/linking';
import { WebFunnelError } from '../src/errors';
import { createClient } from '../src/client';
import { config, deferred, empty, fixture, meter, samplePreviewSession } from './native-fixture';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test('Strict Mode setup and unmount leave native session and purchase ownership intact', async () => {
  const native = fixture(), client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<StrictMode><NuxieProvider client={client} configuration={config}><></></NuxieProvider></StrictMode>); });
  expect(native.calls.filter(c => c.method === 'configure')).toHaveLength(1);
  await act(async () => tree.unmount());
  expect(native.calls.filter(c => c.method === 'shutdown')).toHaveLength(0);
  expect(client.getStatus().state).toBe('configured');
});

test('Feature selector does not fetch or rerender for unrelated native access changes', async () => {
  const native = fixture(), client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  await client.configure(config); let renders = 0;
  function Selected() { renders++; const selected = useFeature('a'); return <>{selected.state}</>; }
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<NuxieProvider client={client}><Selected /></NuxieProvider>); });
  const aMeter = meter('a'), bMeter = meter('b');
  await act(async () => native.snapshot({ ...empty, revision: '1', state: 'ready', all: { a: aMeter } }));
  const before = renders;
  await act(async () => native.snapshot({ ...empty, revision: '2', state: 'ready', all: { a: aMeter, b: bMeter } }));
  expect(renders).toBe(before);
  expect(native.calls.filter(c => c.method === 'hasFeature')).toHaveLength(0);
  await act(async () => tree.unmount());
});

test('event hooks use the latest callback and unsubscribe on unmount', async () => {
  const native = fixture(), client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  await client.configure(config); const values: string[] = [];
  function Events({ label }: { label: string }) { useNuxieFeatureChange(() => values.push(label)); return null; }
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<NuxieProvider client={client}><Events label="old" /></NuxieProvider>); });
  await act(async () => tree.update(<NuxieProvider client={client}><Events label="new" /></NuxieProvider>));
  const change = { featureId: 'premium', oldValue: null, newValue: meter('premium') };
  native.emit('featureChange', change);
  await act(async () => tree.unmount()); native.emit('featureChange', change);
  expect(values).toEqual(['new']);
});

test('useNuxieWebClaim and useNuxieWebClaimFailed deliver claim events and unsubscribe on unmount', async () => {
  const native = fixture(), client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  await client.configure(config);
  const claims: string[] = [];
  const failures: WebFunnelError[] = [];
  function ClaimListener() {
    useNuxieWebClaim(result => claims.push(result.kind));
    useNuxieWebClaimFailed(error => failures.push(error));
    return null;
  }
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<NuxieProvider client={client}><ClaimListener /></NuxieProvider>); });
  native.emit('webClaimRedeemed', {
    status: 'redeemed',
    outcome: 'folded_web_person',
    kind: 'web_claim',
    isWebSessionReturn: false,
    personId: 'p1',
    verifiedEmail: null,
    stripeCustomerId: null,
    entitlements: { pro: true },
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
  });
  native.emit('webClaimFailed', {
    code: 'claim_expired',
    message: 'Claim expired',
    statusCode: 410,
    manageUrl: 'https://demo.nuxie.app/manage',
    retryAfterMs: null,
    isRetryable: false,
  });
  await act(async () => tree.unmount());
  native.emit('webClaimRedeemed', {
    status: 'redeemed',
    outcome: 'same_person',
    kind: 'web_session_return',
    isWebSessionReturn: true,
    personId: 'p1',
    verifiedEmail: null,
    stripeCustomerId: null,
    entitlements: {},
    features: {},
    customerProperties: {},
    webContext: null,
    authoredExperienceId: 'exp_1',
    returnRoute: 'done',
    returnParams: null,
    returnMode: 'replace',
    persistedState: null,
    sessionId: 'wss_1',
    cancelled: false,
  });
  native.emit('webClaimFailed', {
    code: 'claim_used',
    message: 'Claim already used',
    statusCode: 410,
    manageUrl: null,
    retryAfterMs: null,
    isRetryable: false,
  });
  expect(claims).toEqual(['web_claim']);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toBeInstanceOf(WebFunnelError);
  expect(failures[0]?.code).toBe('claim_expired');
});

function createLinkingFixture(initialUrl: string | null = null) {
  const listeners = new Set<(event: { url: string }) => void>();
  let initialCalls = 0;
  const adapter: NuxieLinkingAdapter = {
    getInitialURL: async () => {
      initialCalls += 1;
      return initialUrl;
    },
    addEventListener: (_type, listener) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
  };
  return {
    adapter,
    listeners,
    getInitialCalls: () => initialCalls,
    emitUrl: (url: string) => {
      for (const listener of [...listeners]) listener({ url });
    },
  };
}

test('NuxieProvider auto-wires Linking cold-start and warm URLs once configured, deduplicating Strict Mode remounts', async () => {
  const native = fixture();
  const configureGate = deferred<string>();
  const originalConfigure = native.module.configure;
  native.module.configure = async input => {
    const response = await originalConfigure(input);
    await configureGate.promise;
    return response;
  };
  const client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  const linking = createLinkingFixture('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_cold_1');
  const states: string[] = [];

  function PreviewIndicator() {
    const state = usePreviewSession();
    useNuxiePreviewSession(next => states.push(next.status));
    return <>{state.status}</>;
  }

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <StrictMode>
        <NuxieProvider client={client} configuration={config} linking={linking.adapter}>
          <PreviewIndicator />
        </NuxieProvider>
      </StrictMode>,
    );
  });

  // Not dispatched yet while configure() is still in flight.
  expect(native.calls.filter(c => c.method === 'handleDeepLink')).toHaveLength(0);

  await act(async () => {
    configureGate.resolve('ok');
    await Promise.resolve();
  });

  // Cold-start initial URL drained exactly once despite StrictMode double-mount.
  expect(native.calls.filter(c => c.method === 'handleDeepLink')).toHaveLength(1);
  expect(native.calls.filter(c => c.method === 'handleDeepLink')[0]?.args[1]).toBe(
    'https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_cold_1',
  );
  expect(tree.toJSON()).toBe('active');
  expect(states).toEqual(['active']);

  // Duplicate cold-start delivery via warm 'url' event within dedupe window is ignored.
  await act(async () => {
    linking.emitUrl('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_cold_1');
  });
  expect(native.calls.filter(c => c.method === 'handleDeepLink')).toHaveLength(1);

  // Distinct warm preview URL is forwarded immediately.
  await act(async () => {
    linking.emitUrl('stillwater://nuxie-preview?token=bs_warm_2');
  });
  expect(native.calls.filter(c => c.method === 'handleDeepLink')).toHaveLength(2);
  expect(native.calls.filter(c => c.method === 'handleDeepLink')[1]?.args[1]).toBe(
    'stillwater://nuxie-preview?token=bs_warm_2',
  );

  // Native state update flows through usePreviewSession and useNuxiePreviewSession.
  await act(async () => {
    native.emit('previewSessionState', {
      status: 'ended',
      session: samplePreviewSession(),
      reason: 'revoked',
      message: 'This preview session was revoked.',
    });
  });
  expect(tree.toJSON()).toBe('ended');
  expect(states).toEqual(['active', 'ended']);

  await act(async () => tree.unmount());
  expect(linking.listeners.size).toBe(0);
});

test('NuxieProvider respects autoHandleDeepLinks={false} and reports deep link errors via onError', async () => {
  const native = fixture();
  const client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  await client.configure(config);
  const linking = createLinkingFixture('stillwater://nuxie-preview?token=bs_1');

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <NuxieProvider client={client} autoHandleDeepLinks={false} linking={linking.adapter}>
        <></>
      </NuxieProvider>,
    );
  });
  expect(linking.getInitialCalls()).toBe(0);
  expect(linking.listeners.size).toBe(0);
  await act(async () => tree.unmount());

  native.module.handleDeepLink = async () => {
    throw new Error('preview override disabled');
  };
  const errors: Error[] = [];
  await act(async () => {
    tree = create(
      <NuxieProvider client={client} linking={linking.adapter} onError={err => errors.push(err)}>
        <></>
      </NuxieProvider>,
    );
  });
  expect(errors).toHaveLength(1);
  expect(errors[0]?.message).toBe('preview override disabled');
  await act(async () => tree.unmount());
});

test('NuxieProvider preserves cold-start preview QR link even if an unrelated warm URL arrives before configure finishes', async () => {
  const native = fixture();
  const configureGate = deferred<string>();
  const originalConfigure = native.module.configure;
  native.module.configure = async input => {
    const response = await originalConfigure(input);
    await configureGate.promise;
    return response;
  };
  const client = createClient(async () => ({ module: native.module, platform: 'ios' }));
  const linking = createLinkingFixture('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_keep_me');

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <NuxieProvider client={client} configuration={config} linking={linking.adapter}>
        <></>
      </NuxieProvider>,
    );
  });

  // Unrelated navigation/auth URL arrives before configure() finishes.
  await act(async () => {
    linking.emitUrl('myapp://auth/callback?code=123');
  });

  await act(async () => {
    configureGate.resolve('ok');
    await Promise.resolve();
  });

  const handledUrls = native.calls
    .filter(c => c.method === 'handleDeepLink')
    .map(c => c.args[1]);
  expect(handledUrls).toEqual([
    'https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_keep_me',
    'myapp://auth/callback?code=123',
  ]);
  expect(client.getPreviewSessionState().status).toBe('active');

  // Duplicate warm delivery of the preview URL immediately after draining multiple pending URLs is still deduped.
  await act(async () => {
    linking.emitUrl('https://acme.nuxie.app/nuxie-preview/plat_1#token=bs_keep_me');
  });
  expect(native.calls.filter(c => c.method === 'handleDeepLink')).toHaveLength(2);
  await act(async () => tree.unmount());
});
