import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { PropsWithChildren } from 'react';
import type { WebFunnelError } from './errors';
import type { AppAction, FeatureChange, FeatureSelection, NuxieClient, NuxieConfiguration, WebClaimRedemptionResult } from './types';
import { nuxie } from './singleton';
const Context = createContext<NuxieClient>(nuxie);
export interface NuxieProviderProps extends PropsWithChildren {
  client?: NuxieClient;
  configuration?: NuxieConfiguration;
  onFeatureChange?: (change: FeatureChange) => void;
  onAppAction?: (action: AppAction) => void;
  onWebClaimRedeemed?: (result: WebClaimRedemptionResult) => void;
  onWebClaimFailed?: (error: WebFunnelError) => void;
  onError?: (error: Error) => void;
}
export function NuxieProvider({ client = nuxie, configuration, children, ...handlers }: NuxieProviderProps) {
  const current = useRef(handlers); current.current = handlers;
  useEffect(() => {
    const off = [client.onFeatureChange(v => current.current.onFeatureChange?.(v)),
      client.onAppAction(v => current.current.onAppAction?.(v)),
      client.onWebClaimRedeemed(v => current.current.onWebClaimRedeemed?.(v)),
      client.onWebClaimFailed(v => current.current.onWebClaimFailed?.(v)),
      client.onError(v => current.current.onError?.(v))];
    return () => off.forEach(unsubscribe => unsubscribe());
  }, [client]);
  useEffect(() => {
    let mounted = true;
    if (configuration) void client.configure(configuration).catch(error => { if (mounted) { try { current.current.onError?.(error); } catch { /* Consumer error handler must not create an unhandled rejection. */ } } });
    return () => { mounted = false; };
  }, [client, configuration]);
  return <Context.Provider value={client}>{children}</Context.Provider>;
}
export function useNuxie() { return useContext(Context); }
export function useNuxieStatus() { const client = useNuxie(); return useSyncExternalStore(client.subscribeStatus, client.getStatus, client.getStatus); }
export function useFeatures() { const client = useNuxie(); return useSyncExternalStore(client.subscribeFeatures, client.getFeatures, client.getFeatures); }
export function useFeature(featureId: string): FeatureSelection {
  const client = useNuxie();
  const previous = useRef<FeatureSelection | null>(null);
  const get = () => {
    const snapshot = client.getFeatures(), access = Object.hasOwn(snapshot.all, featureId) ? snapshot.all[featureId] : null;
    if (previous.current?.state !== snapshot.state || previous.current.access !== access) previous.current = Object.freeze({ state: snapshot.state, access });
    return previous.current;
  };
  return useSyncExternalStore(client.subscribeFeatures, get, get);
}
export function useNuxieFeatureChange(handler: (change: FeatureChange) => void) {
  const client = useNuxie(), current = useRef(handler); current.current = handler;
  useEffect(() => client.onFeatureChange(value => current.current(value)), [client]);
}
export function useNuxieAppAction(handler: (action: AppAction) => void) {
  const client = useNuxie(), current = useRef(handler); current.current = handler;
  useEffect(() => client.onAppAction(value => current.current(value)), [client]);
}
export function useNuxieWebClaim(handler: (result: WebClaimRedemptionResult) => void) {
  const client = useNuxie(), current = useRef(handler); current.current = handler;
  useEffect(() => client.onWebClaimRedeemed(value => current.current(value)), [client]);
}
export function useNuxieWebClaimFailed(handler: (error: WebFunnelError) => void) {
  const client = useNuxie(), current = useRef(handler); current.current = handler;
  useEffect(() => client.onWebClaimFailed(value => current.current(value)), [client]);
}
