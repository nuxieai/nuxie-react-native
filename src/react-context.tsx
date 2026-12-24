import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { PropsWithChildren } from 'react';
import type { WebFunnelError } from './errors';
import { getDefaultLinking, type NuxieLinkingAdapter } from './linking';
import type {
  AppAction,
  FeatureChange,
  FeatureSelection,
  NuxieClient,
  NuxieConfiguration,
  PreviewSessionState,
  WebClaimRedemptionResult,
} from './types';
import { nuxie } from './singleton';

const Context = createContext<NuxieClient>(nuxie);

const INITIAL_URL_DEDUPE_WINDOW_MS = 2_000;
const consumedInitialUrls = new WeakMap<NuxieClient, WeakMap<NuxieLinkingAdapter, string>>();
const recentDispatchedUrls = new WeakMap<NuxieClient, WeakMap<NuxieLinkingAdapter, { url: string; at: number }>>();

function getConsumedInitialUrl(client: NuxieClient, adapter: NuxieLinkingAdapter): string | undefined {
  return consumedInitialUrls.get(client)?.get(adapter);
}

function setConsumedInitialUrl(client: NuxieClient, adapter: NuxieLinkingAdapter, url: string): void {
  let byAdapter = consumedInitialUrls.get(client);
  if (!byAdapter) {
    byAdapter = new WeakMap<NuxieLinkingAdapter, string>();
    consumedInitialUrls.set(client, byAdapter);
  }
  byAdapter.set(adapter, url);
}

function getRecentDispatchedUrl(client: NuxieClient, adapter: NuxieLinkingAdapter): { url: string; at: number } | undefined {
  return recentDispatchedUrls.get(client)?.get(adapter);
}

function setRecentDispatchedUrl(client: NuxieClient, adapter: NuxieLinkingAdapter, url: string, at: number): void {
  let byAdapter = recentDispatchedUrls.get(client);
  if (!byAdapter) {
    byAdapter = new WeakMap<NuxieLinkingAdapter, { url: string; at: number }>();
    recentDispatchedUrls.set(client, byAdapter);
  }
  byAdapter.set(adapter, { url, at });
}

export interface NuxieProviderProps extends PropsWithChildren {
  client?: NuxieClient;
  configuration?: NuxieConfiguration;
  /** Automatically wire React Native `Linking` (`getInitialURL` + `'url'` events) into `client.handleDeepLink`. Defaults to `true`. */
  autoHandleDeepLinks?: boolean;
  /** Optional custom `Linking`-compatible adapter for tests or custom deep-link routers. */
  linking?: NuxieLinkingAdapter | null;
  onFeatureChange?: (change: FeatureChange) => void;
  onAppAction?: (action: AppAction) => void;
  onWebClaimRedeemed?: (result: WebClaimRedemptionResult) => void;
  onWebClaimFailed?: (error: WebFunnelError) => void;
  onPreviewSessionStateChanged?: (state: PreviewSessionState) => void;
  onError?: (error: Error) => void;
}

export function NuxieProvider({
  client = nuxie,
  configuration,
  autoHandleDeepLinks = true,
  linking,
  children,
  ...handlers
}: NuxieProviderProps) {
  const current = useRef(handlers);
  current.current = handlers;

  useEffect(() => {
    const off = [
      client.onFeatureChange(v => current.current.onFeatureChange?.(v)),
      client.onAppAction(v => current.current.onAppAction?.(v)),
      client.onWebClaimRedeemed(v => current.current.onWebClaimRedeemed?.(v)),
      client.onWebClaimFailed(v => current.current.onWebClaimFailed?.(v)),
      client.onPreviewSessionStateChanged(v => current.current.onPreviewSessionStateChanged?.(v)),
      client.onError(v => current.current.onError?.(v)),
    ];
    return () => off.forEach(unsubscribe => unsubscribe());
  }, [client]);

  useEffect(() => {
    let mounted = true;
    if (configuration) {
      void client.configure(configuration).catch(error => {
        if (mounted) {
          try {
            current.current.onError?.(error);
          } catch {
            /* Consumer error handler must not create an unhandled rejection. */
          }
        }
      });
    }
    return () => {
      mounted = false;
    };
  }, [client, configuration]);

  useEffect(() => {
    if (!autoHandleDeepLinks) return;
    const adapter = linking === undefined ? getDefaultLinking() : linking;
    if (!adapter) return;

    let active = true;
    const pendingUrls: Array<{ url: string; fromInitial: boolean }> = [];
    const MAX_PENDING_URLS = 8;

    const reportError = (error: unknown) => {
      if (!active) return;
      try {
        current.current.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        /* Consumer error handler must not create an unhandled rejection. */
      }
    };

    const dispatchUrl = (url: string, fromInitial: boolean) => {
      const trimmed = url.trim();
      if (!trimmed) return;
      if (fromInitial && getConsumedInitialUrl(client, adapter) === trimmed) return;
      const now = Date.now();
      const recent = getRecentDispatchedUrl(client, adapter);
      if (recent && recent.url === trimmed && now - recent.at < INITIAL_URL_DEDUPE_WINDOW_MS) {
        if (fromInitial) setConsumedInitialUrl(client, adapter, trimmed);
        return;
      }
      if (fromInitial) setConsumedInitialUrl(client, adapter, trimmed);
      setRecentDispatchedUrl(client, adapter, trimmed, now);
      void client.handleDeepLink(trimmed).catch(reportError);
    };

    const enqueueOrDispatch = (url: string, fromInitial: boolean) => {
      if (!active) return;
      const trimmed = url.trim();
      if (!trimmed) return;
      if (fromInitial && getConsumedInitialUrl(client, adapter) === trimmed) return;
      if (client.getStatus().state === 'configured') {
        dispatchUrl(trimmed, fromInitial);
      } else {
        const existingIndex = pendingUrls.findIndex(item => item.url === trimmed);
        if (existingIndex !== -1) {
          if (fromInitial) pendingUrls[existingIndex] = { url: trimmed, fromInitial: true };
          return;
        }
        if (fromInitial) {
          pendingUrls.unshift({ url: trimmed, fromInitial: true });
        } else {
          pendingUrls.push({ url: trimmed, fromInitial: false });
        }
        if (pendingUrls.length > MAX_PENDING_URLS) {
          pendingUrls.splice(MAX_PENDING_URLS);
        }
      }
    };

    const offStatus = client.subscribeStatus(() => {
      if (!active || pendingUrls.length === 0) return;
      if (client.getStatus().state === 'configured') {
        const queued = pendingUrls.splice(0, pendingUrls.length);
        for (const item of queued) {
          dispatchUrl(item.url, item.fromInitial);
        }
      }
    });

    const subscription = adapter.addEventListener('url', event => {
      if (event && typeof event.url === 'string') {
        enqueueOrDispatch(event.url, false);
      }
    });

    void Promise.resolve(adapter.getInitialURL())
      .then(url => {
        if (active && typeof url === 'string') {
          enqueueOrDispatch(url, true);
        }
      })
      .catch(reportError);

    return () => {
      active = false;
      pendingUrls.length = 0;
      offStatus();
      subscription.remove();
    };
  }, [autoHandleDeepLinks, client, linking]);

  return <Context.Provider value={client}>{children}</Context.Provider>;
}

export function useNuxie() { return useContext(Context); }
export function useNuxieStatus() { const client = useNuxie(); return useSyncExternalStore(client.subscribeStatus, client.getStatus, client.getStatus); }
export function useFeatures() { const client = useNuxie(); return useSyncExternalStore(client.subscribeFeatures, client.getFeatures, client.getFeatures); }
export function usePreviewSession() {
  const client = useNuxie();
  return useSyncExternalStore(client.subscribePreviewSessionState, client.getPreviewSessionState, client.getPreviewSessionState);
}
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
export function useNuxiePreviewSession(handler: (state: PreviewSessionState) => void) {
  const client = useNuxie(), current = useRef(handler); current.current = handler;
  useEffect(() => client.onPreviewSessionStateChanged(value => current.current(value)), [client]);
}
