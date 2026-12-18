import { expect, test } from 'bun:test';
import React, { StrictMode } from 'react';
import { act, create } from 'react-test-renderer';
import type { ReactTestRenderer } from 'react-test-renderer';
import { NuxieProvider, useFeature, useNuxieFeatureChange, useNuxieWebClaim, useNuxieWebClaimFailed } from '../src/react-context';
import { WebFunnelError } from '../src/errors';
import { createClient } from '../src/client';
import { config, empty, fixture, meter } from './native-fixture';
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
