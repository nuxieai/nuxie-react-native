import type { Spec } from '../src/specs/NativeNuxie';
import type { FeatureAccess, FeatureSnapshot } from '../src/types';
export const empty = { state: 'unknown', all: {}, identityGeneration: '0', revision: '0' } as const;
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
      return JSON.stringify({ contract: 2, session, nativeVersion: '0.11.0', snapshot: empty });
    },
    shutdown: async (...args) => record('shutdown', ...args),
    identify: async (...args) => record('identify', ...args),
    reset: async (...args) => record('reset', ...args),
    getIdentity: async () => JSON.stringify({ distinctId: 'customer', anonymousId: 'anon', isIdentified: true }),
    trigger: async (...args) => record('trigger', ...args),
    dismiss: async (...args) => record('dismiss', ...args),
    navigate: async (...args) => { record('navigate', ...args); return true; },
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
    onEvent: listener => { listeners.add(listener); return { remove: () => { listeners.delete(listener); } }; },
  };
  return { module, calls, listeners, emit(name: string, payload: unknown, override = session) {
    for (const listener of listeners) listener(JSON.stringify({ session: override, name, payload }));
  }, snapshot(snapshot: FeatureSnapshot) { this.emit('features', snapshot); } };
}
export const config = { apiKeys: { ios: 'pk-ios', android: 'pk-android' } } as const;
export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
