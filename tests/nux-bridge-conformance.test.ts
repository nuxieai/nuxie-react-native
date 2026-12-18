import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NuxieError } from '../src/errors';
import {
  createStandaloneNux,
  decodeIntrinsicSize,
  decodeOutcome,
  encodeExternResult,
  serializeStoreProduct,
} from '../src/nux';
import {
  NuxCallResult,
  NuxSource,
  NuxStoreConfig,
  NuxStoreError,
  decodeNuxValueMap,
  encodeNuxValueMap,
  normalizeStorePurchaseStatus,
  serializeNuxSource,
  validateCachePolicy,
  validateColorSchemeMode,
  validatePresentationMode,
  validateTaggedNuxValue,
  validateTrustPolicy,
  type NuxCallResult as NuxCallResultType,
  type NuxSource as NuxSourceType,
  type NuxStoreProduct,
  type NuxTrustPolicy as NuxTrustPolicyType,
  type NuxValue,
} from '../src/nux-types';
import { fixture } from './native-fixture';

interface ConformanceFixture {
  schemaVersion: number;
  contract: string;
  nuxSource: {
    valid: Array<{ id: string; wire: Record<string, unknown>; expectedKind: string }>;
    invalid: Array<{ id: string; wire: Record<string, unknown>; expectedErrorCode: string }>;
  };
  nuxTrustPolicy: {
    valid: Array<{ id: string; wire: Record<string, unknown>; expectedKind: string }>;
    invalid: Array<{ id: string; wire: Record<string, unknown>; expectedErrorCode: string }>;
  };
  nuxCachePolicy: {
    valid: Array<{ id: string; wire: string }>;
    invalid: Array<{ id: string; wire: string; expectedErrorCode: string }>;
  };
  nuxPresentationMode: {
    valid: Array<{ id: string; wire: string }>;
    invalid: Array<{ id: string; wire: string; expectedErrorCode: string }>;
  };
  nuxColorSchemeMode: {
    valid: Array<{ id: string; wire: string }>;
    invalid: Array<{ id: string; wire: string; expectedErrorCode: string }>;
  };
  nuxValue: {
    valid: Array<{ id: string; kind: string; wire: Record<string, unknown> }>;
    invalid: Array<{ id: string; wire: Record<string, unknown>; expectedErrorCode: string; maxDepthLimit?: number }>;
  };
  nuxExternResult: {
    valid: Array<{ id: string; wire: Record<string, unknown>; expectedKind: string }>;
    fallbackToFailure: Array<{ id: string; wire: Record<string, unknown>; expectedFailureCode: string }>;
  };
  nuxStoreProduct: {
    valid: Array<{ id: string; wire: { found: boolean; product?: NuxStoreProduct }; expectedFound: boolean }>;
    errors: Array<{ id: string; wire: { errorCode: string; errorMessage: string }; expectedStoreError: string }>;
  };
  nuxStoreHas: {
    valid: Array<{ id: string; wire: { owned: boolean }; expectedOwned: boolean }>;
    errors: Array<{ id: string; wire: { errorCode: string; errorMessage: string }; expectedStoreError: string }>;
  };
  nuxStorePurchaseStatus: {
    valid: Array<{ id: string; wire: string }>;
    fallbackToFailed: Array<{ id: string; wire: string; expectedStatus: string }>;
  };
  nuxOutcome: {
    valid: Array<{ id: string; wire: Record<string, unknown>; expectedKind: string }>;
  };
  eventEnvelopes: {
    nuxExternCall: Array<{ id: string; envelope: { standalone: boolean; name: string; payload: Record<string, unknown> } }>;
    nuxStoreRequest: Array<{ id: string; envelope: { standalone: boolean; name: string; payload: Record<string, unknown> } }>;
    nuxOutcome: Array<{ id: string; envelope: { standalone: boolean; name: string; payload: Record<string, unknown> } }>;
    nuxIntrinsicSize: Array<{ id: string; envelope: { standalone: boolean; name: string; payload: Record<string, unknown> } }>;
  };
}

const vectors: ConformanceFixture = JSON.parse(
  readFileSync(resolve(import.meta.dir, 'fixtures/nux-bridge-conformance.json'), 'utf8'),
);

function expectNuxieErrorCode(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
    expect.unreachable(`Expected NuxieError(${expectedCode}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(NuxieError);
    expect((error as NuxieError).code).toBe(expectedCode);
  }
}

describe('Nux standalone bridge canonical wire conformance', () => {
  test('fixture metadata matches canonical v1 bridge wire contract', () => {
    expect(vectors.schemaVersion).toBe(1);
    expect(vectors.contract).toBe('nux-standalone-bridge-wire-v1');
  });

  test('validates and serializes all canonical nuxSource vectors', () => {
    for (const vector of vectors.nuxSource.valid) {
      const encoded = serializeNuxSource(vector.wire as unknown as NuxSourceType);
      expect(encoded.kind).toBe(vector.expectedKind);
    }
    for (const vector of vectors.nuxSource.invalid) {
      expectNuxieErrorCode(
        () => serializeNuxSource(vector.wire as unknown as NuxSourceType),
        vector.expectedErrorCode,
      );
    }
  });

  test('validates and serializes all canonical nuxTrustPolicy vectors', () => {
    for (const vector of vectors.nuxTrustPolicy.valid) {
      const encoded = validateTrustPolicy(vector.wire as unknown as NuxTrustPolicyType);
      expect(encoded.kind).toBe(vector.expectedKind);
      if (vector.wire.antiRollbackTrustDomain) {
        expect(encoded.antiRollbackTrustDomain).toBe(vector.wire.antiRollbackTrustDomain);
      }
      if (vector.wire.watermarkStoragePath) {
        expect(encoded.watermarkStoragePath).toBe(vector.wire.watermarkStoragePath);
      }
    }
    for (const vector of vectors.nuxTrustPolicy.invalid) {
      expectNuxieErrorCode(
        () => validateTrustPolicy(vector.wire as unknown as NuxTrustPolicyType),
        vector.expectedErrorCode,
      );
    }
  });

  test('validates canonical cachePolicy, presentationMode, and colorSchemeMode enums', () => {
    for (const vector of vectors.nuxCachePolicy.valid) {
      expect(validateCachePolicy(vector.wire)).toBe(vector.wire);
    }
    for (const vector of vectors.nuxCachePolicy.invalid) {
      expectNuxieErrorCode(() => validateCachePolicy(vector.wire), vector.expectedErrorCode);
    }

    for (const vector of vectors.nuxPresentationMode.valid) {
      expect(validatePresentationMode(vector.wire)).toBe(vector.wire);
    }
    for (const vector of vectors.nuxPresentationMode.invalid) {
      expectNuxieErrorCode(() => validatePresentationMode(vector.wire), vector.expectedErrorCode);
    }

    for (const vector of vectors.nuxColorSchemeMode.valid) {
      expect(validateColorSchemeMode(vector.wire)).toBe(vector.wire);
    }
    for (const vector of vectors.nuxColorSchemeMode.invalid) {
      expectNuxieErrorCode(() => validateColorSchemeMode(vector.wire), vector.expectedErrorCode);
    }
  });

  test('round-trips all canonical valid nuxValue vectors and rejects invalid vectors', () => {
    for (const vector of vectors.nuxValue.valid) {
      const validated = validateTaggedNuxValue(vector.wire);
      expect(validated.t).toBe(vector.kind);
      const roundTripped = decodeNuxValueMap(JSON.parse(JSON.stringify(encodeNuxValueMap({ v: validated }))));
      expect(roundTripped.v).toEqual(vector.wire as unknown as NuxValue);
    }
    for (const vector of vectors.nuxValue.invalid) {
      if (vector.maxDepthLimit !== undefined && vector.maxDepthLimit < 64) {
        continue;
      }
      expectNuxieErrorCode(() => validateTaggedNuxValue(vector.wire), vector.expectedErrorCode);
    }
  });

  test('encodes canonical nuxExternResult vectors and rejects malformed fallback shapes', () => {
    for (const vector of vectors.nuxExternResult.valid) {
      let model: NuxCallResultType;
      if (vector.wire.kind === 'ok') {
        model = vector.wire.value === undefined
          ? NuxCallResult.ok()
          : NuxCallResult.ok(validateTaggedNuxValue(vector.wire.value));
      } else if (vector.wire.kind === 'fields') {
        const items = (vector.wire.fields as unknown[]).map(item => validateTaggedNuxValue(item));
        model = NuxCallResult.fields(items);
      } else {
        model = NuxCallResult.failure(
          String(vector.wire.reason),
          String(vector.wire.message),
          vector.wire.code as 'offline' | 'timeout' | 'refused' | 'shape' | 'error',
        );
      }
      expect(JSON.parse(encodeExternResult(model))).toEqual(vector.wire);
    }

    for (const vector of vectors.nuxExternResult.fallbackToFailure) {
      const candidate =
        vector.wire.kind === 'fields'
          ? { kind: 'fields', values: vector.wire.fields }
          : vector.wire;
      expect(() => encodeExternResult(candidate as unknown as NuxCallResultType)).toThrow();
    }
  });

  test('encodes canonical nuxStoreProduct, nuxStoreHas, and nuxStorePurchaseStatus vectors', () => {
    for (const vector of vectors.nuxStoreProduct.valid) {
      if (vector.expectedFound && vector.wire.product) {
        expect(serializeStoreProduct(vector.wire.product)).toEqual(vector.wire.product as unknown as Record<string, unknown>);
      }
    }
    for (const vector of vectors.nuxStoreProduct.errors) {
      const err = new NuxStoreError(
        vector.expectedStoreError as 'offline' | 'timeout' | 'other',
        vector.wire.errorMessage,
      );
      expect(err.code).toBe(vector.wire.errorCode);
      expect(err.message).toBe(vector.wire.errorMessage);
    }
    for (const vector of vectors.nuxStorePurchaseStatus.valid) {
      expect(normalizeStorePurchaseStatus(vector.wire)).toBe(vector.wire);
    }
    for (const vector of vectors.nuxStorePurchaseStatus.fallbackToFailed) {
      expect(normalizeStorePurchaseStatus(vector.wire)).toBe(vector.expectedStatus);
    }
  });

  test('decodes all canonical nuxOutcome and eventEnvelope vectors through createStandaloneNux', async () => {
    for (const vector of vectors.nuxOutcome.valid) {
      const decoded = decodeOutcome(vector.wire);
      expect(decoded.kind).toBe(vector.expectedKind);
      if (decoded.kind === 'dismissed') {
        expect(decoded.reason).toBe(vector.wire.reason as string | undefined);
      } else if (decoded.kind === 'failed') {
        expect(decoded.code).toBe(vector.wire.errorCode);
        expect(decoded.message).toBe(vector.wire.errorMessage);
      }
    }

    for (const vector of vectors.eventEnvelopes.nuxIntrinsicSize) {
      expect(decodeIntrinsicSize(vector.envelope.payload)).toEqual({
        width: vector.envelope.payload.width as number,
        height: vector.envelope.payload.height as number,
      });
    }

    // Drive the live runtime with canonical envelopes (with future expiry).
    const native = fixture();
    const nux = createStandaloneNux(async () => ({ module: native.module, platform: 'ios' }));
    const receivedSizes: Array<{ width: number; height: number }> = [];
    const seenExterns: string[] = [];

    const inline = await nux._registerInlineSession(NuxSource.appBundle('conformance.nux'), {
      onIntrinsicSizeChange: size => receivedSizes.push(size),
      sendHandlers: {
        'acme/analytics::track': call => {
          seenExterns.push(`${call.library ?? ''}::${call.name}:${String(call.awaited)}`);
          return NuxCallResult.ok();
        },
      },
      sourceHandlers: {
        'acme/account::profile': call => {
          seenExterns.push(`${call.library ?? ''}::${call.name}:${String(call.awaited)}`);
          return NuxCallResult.ok(call.arguments.userId);
        },
        currentStreak: call => {
          seenExterns.push(`${call.name}:${String(call.awaited)}`);
          return NuxCallResult.ok({ t: 'number', v: 7 });
        },
      },
      store: NuxStoreConfig.custom({
        async product(id) {
          return { id, title: 'Pro Annual', price: '$49.99', period: 'year', owned: false };
        },
        async has() {
          return true;
        },
        async purchase() {
          return 'completed';
        },
        async restore() {
          return 'completed';
        },
      }),
    });

    const futureExpiry = Date.now() + 60_000;
    for (const vector of vectors.eventEnvelopes.nuxExternCall) {
      const payload = {
        ...vector.envelope.payload,
        sessionId: inline.sessionId,
        ...(vector.envelope.payload.expiresAtMs !== undefined ? { expiresAtMs: futureExpiry } : {}),
      };
      native.emitStandalone(vector.envelope.name, payload);
    }
    for (const vector of vectors.eventEnvelopes.nuxStoreRequest) {
      const payload = {
        ...vector.envelope.payload,
        sessionId: inline.sessionId,
        expiresAtMs: futureExpiry,
      };
      native.emitStandalone(vector.envelope.name, payload);
    }
    for (const vector of vectors.eventEnvelopes.nuxIntrinsicSize) {
      native.emitStandalone(vector.envelope.name, {
        ...vector.envelope.payload,
        sessionId: inline.sessionId,
      });
    }

    await new Promise(resolveDelay => setTimeout(resolveDelay, 20));

    expect(seenExterns).toEqual([
      'acme/analytics::track:false',
      'acme/account::profile:true',
      'currentStreak:true',
    ]);
    expect(receivedSizes).toEqual(
      vectors.eventEnvelopes.nuxIntrinsicSize.map(v => ({
        width: v.envelope.payload.width as number,
        height: v.envelope.payload.height as number,
      })),
    );
    expect(native.calls.filter(c => c.method === 'completeNuxExternCall')).toHaveLength(3);
    expect(native.calls.filter(c => c.method === 'completeNuxStoreProduct')).toHaveLength(1);
    expect(native.calls.filter(c => c.method === 'completeNuxStoreHas')).toHaveLength(1);
    expect(native.calls.filter(c => c.method === 'completeNuxStoreStatus')).toHaveLength(2);
  });
});
