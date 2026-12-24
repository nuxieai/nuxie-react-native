import type { NativeBinding } from './native-module';
import { NuxieError, asError } from './errors';
import type { WebFunnelError } from './errors';
import type {
  AppAction,
  FeatureAccess,
  FeatureChange,
  FeatureSnapshot,
  NuxieClient,
  NuxieConfiguration,
  NuxieDiagnostics,
  NuxieStatus,
  PreviewSession,
  PreviewSessionState,
  PurchaseController,
  Unsubscribe,
  WebClaimRedemptionResult,
  WebSession,
  WebSessionRequest,
} from './types';
import * as wire from './wire';

const BRIDGE_CONTRACT = 4;
const WRAPPER_VERSION = '0.14.0';
const EMPTY = wire.frozen<FeatureSnapshot>({ state: 'unknown', all: {}, revision: '0', identityGeneration: '0' });
const INACTIVE_PREVIEW = wire.frozen<PreviewSessionState>({ status: 'inactive' });
const UNCONFIGURED = Object.freeze({ state: 'unconfigured' } as const);

/** Internal factory: applications receive one process singleton or inject their own public client. */
export function createClient(load: () => Promise<NativeBinding>): NuxieClient {
  let binding: NativeBinding | undefined;
  let status: NuxieStatus = UNCONFIGURED;
  let features = EMPTY;
  let previewState: PreviewSessionState = INACTIVE_PREVIEW;
  let previewEventSeenDuringConfigure = false;
  let previewRuntimeChangedDuringConfigure = false;
  let featuresEventSeenDuringConfigure = false;
  let previewEventSeq = 0;
  let previewIdentityConfirmed = true;
  let session: string | undefined;
  let configurationKey: string | undefined;
  let controller: PurchaseController | undefined;
  let setup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let detach: Unsubscribe | undefined;
  let epoch = 0;
  let runtimeEpoch = 0;
  let identityEpoch = 0;
  let knownIdentifiedId: string | null = null;
  const pendingTransitions: Array<{
    targetId: string | null;
    runtimeEpoch: number;
    personChanged: boolean;
    startGen: bigint;
    awaitingPreSwitchGen: boolean;
  }> = [];
  let minClaimGeneration: bigint | null = null;
  let lastError: NuxieError | null = null;
  const statuses = new Set<() => void>(), snapshots = new Set<() => void>();
  const previewSubscribers = new Set<() => void>();
  const previewListeners = new Set<(value: PreviewSessionState) => void>();
  const featureChanges = new Set<(value: FeatureChange) => void>(), actions = new Set<(value: AppAction) => void>();
  const webClaims = new Set<(value: WebClaimRedemptionResult) => void>();
  const webClaimFailures = new Set<(value: WebFunnelError) => void>();
  const errors = new Set<(value: Error) => void>();
  const commerceRequests = new Set<string>();
  function report(error: unknown) {
    const normalized = asError(error);
    lastError = normalized;
    for (const listener of errors) { try { listener(normalized); } catch { /* Error reporting must not recurse. */ } }
  }
  function notify<T>(listeners: Set<(value: T) => void>, value: T) {
    for (const listener of [...listeners]) { try { listener(value); } catch (error) { report(error); } }
  }
  function subscribe<T>(listeners: Set<T>, listener: T): Unsubscribe { listeners.add(listener); return () => { listeners.delete(listener); }; }
  function setStatus(value: NuxieStatus) { status = Object.freeze(value); notify(statuses, undefined); }
  function hasActiveIdentityTransition(): boolean {
    return pendingTransitions.some(entry => entry.runtimeEpoch === runtimeEpoch);
  }
  type PreviewIdentityHint = { isIdentified: boolean; distinctId: string | null; identityGeneration?: string };
  function normalizeIdentityHint(identityHint: PreviewIdentityHint): string | null {
    return identityHint.isIdentified && identityHint.distinctId
      ? identityHint.distinctId.trim() || null
      : null;
  }
  function applyIdentityHint(identityHint: PreviewIdentityHint) {
    knownIdentifiedId = normalizeIdentityHint(identityHint);
    previewIdentityConfirmed = true;
  }
  function publishPreview(
    next: PreviewSessionState,
    identityHint?: PreviewIdentityHint,
  ) {
    const previous = previewState;
    if (samePreviewState(previous, next)) {
      if (identityHint && !previewIdentityConfirmed) {
        const preMutationId = normalizeIdentityHint(identityHint);
        const preMutationGen = identityHint.identityGeneration !== undefined ? BigInt(identityHint.identityGeneration) : null;
        previewIdentityConfirmed = true;
        if (!hasActiveIdentityTransition()) {
          knownIdentifiedId = preMutationId;
        } else {
          // A promise-first preview transition left identity and generation unresolved while an
          // immediate identify()/reset() started; reconcile both against the authoritative event.
          const firstPending = pendingTransitions.find(entry => entry.runtimeEpoch === runtimeEpoch);
          if (firstPending) {
            if (preMutationId !== null && firstPending.targetId !== preMutationId) {
              firstPending.personChanged = true;
            }
            if (preMutationGen !== null) {
              if (preMutationGen > firstPending.startGen) {
                firstPending.startGen = preMutationGen;
              }
              firstPending.awaitingPreSwitchGen = false;
            }
          }
        }
      }
      return;
    }
    if (isPreviewRuntimeTransition(previous, next)) {
      previewRuntimeChangedDuringConfigure = true;
      ++runtimeEpoch;
      ++identityEpoch;
      minClaimGeneration = null;
      if (identityHint) {
        applyIdentityHint(identityHint);
      } else {
        knownIdentifiedId = null;
        previewIdentityConfirmed = false;
      }
      features = EMPTY;
      notify(snapshots, undefined);
    }
    previewState = next;
    notify(previewSubscribers, undefined);
    notify(previewListeners, next);
  }
  function publish(next: FeatureSnapshot) {
    if (previewState.status === 'ended') return;
    const sameIdentity = next.identityGeneration === features.identityGeneration;
    if (sameIdentity && BigInt(next.revision) < BigInt(features.revision)) return;
    if (BigInt(next.identityGeneration) < BigInt(features.identityGeneration)) return;
    const all = Object.fromEntries(Object.entries(next.all).map(([key, value]) => {
      const previous = sameIdentity ? features.all[key] : undefined;
      return [key, previous && sameAccess(previous, value) ? previous : value];
    }));
    if (sameIdentity && next.revision === features.revision && next.state === features.state &&
      Object.keys(all).length === Object.keys(features.all).length && Object.entries(all).every(([k, v]) => v === features.all[k])) return;
    features = wire.frozen({ ...next, all });
    const firstPending = pendingTransitions.find(entry => entry.runtimeEpoch === runtimeEpoch);
    if (firstPending?.awaitingPreSwitchGen) {
      if (next.state !== 'unknown') {
        const snapGen = BigInt(next.identityGeneration);
        if (snapGen > firstPending.startGen) {
          firstPending.startGen = snapGen;
        }
      }
      firstPending.awaitingPreSwitchGen = false;
    }
    if (minClaimGeneration !== null && BigInt(features.identityGeneration) >= minClaimGeneration) {
      minClaimGeneration = null;
    }
    notify(snapshots, undefined);
  }
  async function commerce(name: string, payload: Record<string, unknown>, attachedSession: string) {
    const requestId = wire.string(payload.requestId), key = `${name}:${requestId}`;
    if (commerceRequests.has(key)) return;
    commerceRequests.add(key);
    const captured = controller, module = binding?.module;
    if (!module) return;
    let result: unknown;
    try {
      if (!captured) throw new Error('No external purchase controller is configured');
      result = name === 'purchase' ? await captured.purchase(wire.product(payload.product)) : await captured.restorePurchases();
      const outcome = wire.object(result);
      if (name === 'restore') wire.restore(outcome);
      else if (!['purchased', 'cancelled', 'pending'].includes(wire.string(outcome.type))) {
        if (outcome.type !== 'failed') wire.invalid('Unknown purchase outcome');
        wire.string(outcome.message);
      }
    } catch { result = { type: 'failed', message: 'External purchase controller failed' }; }
    if (session !== attachedSession) return;
    try {
      if (name === 'purchase') await module.completePurchase(attachedSession, requestId, wire.json(result));
      else await module.completeRestore(attachedSession, requestId, wire.json(result));
    } catch (error) { report(error); }
  }
  function acceptWebClaimEvent(rawPayload: unknown): Record<string, unknown> | null {
    if (stopping || status.state !== 'configured' || hasActiveIdentityTransition()) return null;
    const payload = wire.object(rawPayload);
    const currentGen = BigInt(features.identityGeneration);
    const floor = minClaimGeneration !== null && minClaimGeneration > currentGen ? minClaimGeneration : currentGen;
    const hasValidGen = typeof payload.identityGeneration === 'string' && /^(0|[1-9]\d*)$/.test(payload.identityGeneration);
    if (hasValidGen) {
      if (BigInt(payload.identityGeneration as string) < floor) return null;
    } else if (minClaimGeneration !== null) {
      return null;
    }
    return payload;
  }
  function receive(raw: string, expectedSession: string) {
    try {
      const event = wire.parse(raw);
      if (event.session !== expectedSession || session !== expectedSession) return;
      switch (event.name) {
        case 'features':
          featuresEventSeenDuringConfigure = true;
          publish(wire.snapshot(event.payload));
          break;
        case 'previewSessionState': {
          previewEventSeenDuringConfigure = true;
          ++previewEventSeq;
          const rawPreview = wire.object(event.payload);
          const identityHint = typeof rawPreview.isIdentified === 'boolean'
            ? {
                isIdentified: rawPreview.isIdentified,
                distinctId: typeof rawPreview.distinctId === 'string' ? rawPreview.distinctId : null,
                ...(typeof rawPreview.identityGeneration === 'string' && /^(0|[1-9]\d*)$/.test(rawPreview.identityGeneration)
                  ? { identityGeneration: rawPreview.identityGeneration }
                  : {}),
              }
            : undefined;
          publishPreview(wire.previewSessionState(rawPreview), identityHint);
          break;
        }
        case 'featureChange': notify(featureChanges, wire.featureChange(event.payload)); break;
        case 'appAction': notify(actions, wire.action(event.payload)); break;
        case 'webClaimRedeemed': {
          const payload = acceptWebClaimEvent(event.payload);
          if (payload) notify(webClaims, wire.webClaimRedemption(payload));
          break;
        }
        case 'webClaimFailed': {
          const payload = acceptWebClaimEvent(event.payload);
          if (payload) notify(webClaimFailures, wire.webFunnelError(payload));
          break;
        }
        case 'purchase': case 'restore': void commerce(event.name, wire.object(event.payload), expectedSession).catch(report); break;
        default: wire.invalid('Unknown native event');
      }
    } catch (error) { report(error); }
  }
  function requireSession() {
    if (!binding || !session || status.state !== 'configured' || stopping) throw new NuxieError('notConfigured', 'Await Nuxie configuration before calling this API');
    return { module: binding.module, session, epoch, identityEpoch };
  }
  async function invoke<T>(operation: (context: ReturnType<typeof requireSession>) => Promise<T>, identitySensitive = false): Promise<T> {
    const context = requireSession();
    try {
      const result = await operation(context);
      if (context.epoch !== epoch || context.session !== session || (identitySensitive && context.identityEpoch !== identityEpoch)) {
        throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
      }
      return result;
    } catch (error) {
      if (context.epoch !== epoch || context.session !== session || (identitySensitive && context.identityEpoch !== identityEpoch)) {
        throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
      }
      throw asError(error);
    }
  }
  const client: NuxieClient = {
    configure(configuration) {
      try {
        if (stopping) throw new NuxieError('shuttingDown', 'Await shutdown before configuring Nuxie');
        const normalized = normalize(configuration);
        const key = wire.json(normalized), nextController = configuration.billing?.mode === 'external' ? configuration.billing.controller : undefined;
        if (configurationKey !== undefined) {
          if (key !== configurationKey || nextController !== controller) throw new NuxieError('alreadyConfigured', 'Nuxie configuration cannot change without explicit shutdown');
          return setup ?? Promise.resolve();
        }
        configurationKey = key; controller = nextController;
        const current = ++epoch;
        setup = Promise.resolve().then(async () => {
          try {
            binding = await load();
            session = `rn-${Date.now()}-${current}-${Math.random().toString(36).slice(2)}`;
            const attachedSession = session;
            previewEventSeenDuringConfigure = false;
            previewRuntimeChangedDuringConfigure = false;
            featuresEventSeenDuringConfigure = false;
            previewEventSeq = 0;
            previewIdentityConfirmed = false;
            detach = binding.module.onEvent(raw => receive(raw, attachedSession)).remove;
            const { apiKeys, ...options } = normalized;
            const response = wire.parse(await binding.module.configure(wire.json({ ...options, contract: BRIDGE_CONTRACT, session,
              apiKey: apiKeys[binding.platform] })));
            if (current !== epoch) throw new NuxieError('staleOperation', 'Configuration session was replaced');
            if (response.contract !== BRIDGE_CONTRACT || response.session !== session) throw new NuxieError('incompatibleBridge', 'Nuxie JavaScript and native module differ. Rebuild the native app.');
            lastError = null;
            if (!previewRuntimeChangedDuringConfigure) {
              minClaimGeneration = null;
              if (!previewIdentityConfirmed) {
                knownIdentifiedId = response.isIdentified === true && typeof response.distinctId === 'string' ? response.distinctId.trim() || null : null;
                previewIdentityConfirmed = true;
              }
              if (!previewEventSeenDuringConfigure) {
                const initialPreview = response.previewState === undefined ? INACTIVE_PREVIEW : wire.previewSessionState(response.previewState);
                if (!samePreviewState(previewState, initialPreview)) {
                  previewState = initialPreview;
                  notify(previewSubscribers, undefined);
                  notify(previewListeners, initialPreview);
                }
              }
              if (!featuresEventSeenDuringConfigure) {
                publish(wire.snapshot(response.snapshot));
              }
            }
            setStatus({ state: 'configured', versions: Object.freeze({ wrapper: WRAPPER_VERSION, native: wire.string(response.nativeVersion), contract: BRIDGE_CONTRACT }) });
          } catch (error) {
            detach?.(); detach = undefined;
            session = undefined; configurationKey = undefined; controller = undefined;
            knownIdentifiedId = null; minClaimGeneration = null;
            features = EMPTY; notify(snapshots, undefined);
            publishPreview(INACTIVE_PREVIEW);
            const failure = asError(error);
            lastError = failure;
            setStatus({ state: 'failed', error: failure });
            throw failure;
          } finally { if (current === epoch) setup = undefined; }
        });
        setStatus({ state: 'configuring' });
        return setup;
      } catch (error) { return Promise.reject(asError(error)); }
    },
    getStatus: () => status,
    subscribeStatus: listener => subscribe(statuses, listener),
    getFeatures: () => features,
    subscribeFeatures: listener => subscribe(snapshots, listener),
    async identify(customerId, options = {}) {
      wire.text(customerId, 'customerId'); const properties = wire.json(options);
      const normalizedId = customerId.trim();
      const opRuntimeEpoch = runtimeEpoch;
      const runtimePending = pendingTransitions.filter(t => t.runtimeEpoch === opRuntimeEpoch);
      const effectiveId = runtimePending.length > 0 ? runtimePending[runtimePending.length - 1]!.targetId : knownIdentifiedId;
      if (runtimePending.length === 0 && effectiveId !== null && effectiveId === normalizedId) {
        await invoke(c => c.module.identify(c.session, customerId, properties));
        return;
      }
      const opEpoch = epoch;
      const startGen = BigInt(features.identityGeneration);
      const awaitingPreSwitchGen = !previewIdentityConfirmed && features.state === 'unknown' && features.identityGeneration === '0';
      const entry = {
        targetId: normalizedId,
        runtimeEpoch: opRuntimeEpoch,
        personChanged: effectiveId !== null && effectiveId !== normalizedId,
        startGen,
        awaitingPreSwitchGen,
      };
      pendingTransitions.push(entry);
      ++identityEpoch;
      try {
        await invoke(c => c.module.identify(c.session, customerId, properties));
        if (opEpoch === epoch && opRuntimeEpoch === runtimeEpoch) {
          knownIdentifiedId = normalizedId;
          previewIdentityConfirmed = true;
          if (entry.personChanged) {
            const needed = entry.startGen + 1n;
            if (BigInt(features.identityGeneration) < needed) {
              minClaimGeneration = minClaimGeneration !== null && minClaimGeneration > needed ? minClaimGeneration : needed;
            }
          }
        }
      } finally {
        const index = pendingTransitions.indexOf(entry);
        if (index !== -1) pendingTransitions.splice(index, 1);
      }
    },
    async reset() {
      const opEpoch = epoch;
      const opRuntimeEpoch = runtimeEpoch;
      const startGen = BigInt(features.identityGeneration);
      const awaitingPreSwitchGen = !previewIdentityConfirmed && features.state === 'unknown' && features.identityGeneration === '0';
      const entry = {
        targetId: null,
        runtimeEpoch: opRuntimeEpoch,
        personChanged: true,
        startGen,
        awaitingPreSwitchGen,
      };
      pendingTransitions.push(entry);
      ++identityEpoch;
      try {
        await invoke(c => c.module.reset(c.session));
        if (opEpoch === epoch && opRuntimeEpoch === runtimeEpoch) {
          knownIdentifiedId = null;
          previewIdentityConfirmed = true;
          const needed = entry.startGen + 1n;
          if (BigInt(features.identityGeneration) < needed) {
            minClaimGeneration = minClaimGeneration !== null && minClaimGeneration > needed ? minClaimGeneration : needed;
          }
        }
      } finally {
        const index = pendingTransitions.indexOf(entry);
        if (index !== -1) pendingTransitions.splice(index, 1);
      }
    },
    getDistinctId: () => invoke(async c => wire.string(wire.parse(await c.module.getIdentity(c.session)).distinctId), true),
    getAnonymousId: () => invoke(async c => wire.string(wire.parse(await c.module.getIdentity(c.session)).anonymousId), true),
    getIsIdentified: () => invoke(async c => wire.bool(wire.parse(await c.module.getIdentity(c.session)).isIdentified), true),
    async trigger(event, properties = {}) { wire.text(event, 'event'); const payload = wire.json(properties); await invoke(c => c.module.trigger(c.session, event, payload)); },
    dismiss: () => invoke(c => c.module.dismiss(c.session)),
    async navigate(url) { wire.text(url, 'url'); return invoke(async c => wire.bool(await c.module.navigate(c.session, url))); },
    async canHandleWebClaimUrl(url, options) {
      if (typeof url !== 'string') throw new NuxieError('invalidArgument', 'url must be a string');
      const payload = wire.webClaimLinkOptions(options);
      if (!url.trim()) return false;
      try {
        const resolved = binding ?? await load();
        return wire.bool(await resolved.module.canHandleWebClaimUrl(url, payload));
      } catch (error) { throw asError(error); }
    },
    async canHandlePreviewUrl(url) {
      if (typeof url !== 'string') throw new NuxieError('invalidArgument', 'url must be a string');
      if (!url.trim()) return false;
      try {
        const resolved = binding ?? await load();
        return wire.bool(await resolved.module.canHandlePreviewUrl(url));
      } catch (error) { throw asError(error); }
    },
    async handleDeepLink(url, options) {
      wire.text(url, 'url');
      const payload = wire.webClaimLinkOptions(options);
      const context = requireSession();
      const startPreviewSeq = previewEventSeq;
      try {
        const raw = await context.module.handleDeepLink(context.session, url, payload);
        if (context.epoch !== epoch || context.session !== session) {
          throw new NuxieError('staleOperation', 'The SDK session changed while this operation was pending');
        }
        const parsed = wire.parse(raw);
        const result = wire.nullable(parsed.result, wire.deepLinkResult);
        if (result?.kind === 'webClaim' && context.identityEpoch !== identityEpoch) {
          throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
        }
        if (result?.kind === 'preview' && previewEventSeq === startPreviewSeq) {
          publishPreview(wire.frozen({ status: 'active', session: result.session }));
        }
        return result;
      } catch (error) {
        if (context.epoch !== epoch || context.session !== session) {
          throw new NuxieError('staleOperation', 'The SDK session changed while this operation was pending');
        }
        const normalized = asError(error);
        if (normalized.name === 'WebFunnelError' && context.identityEpoch !== identityEpoch) {
          throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
        }
        throw normalized;
      }
    },
    async handleIntent(options) {
      const payload = wire.webClaimLinkOptions(options);
      const context = requireSession();
      const startPreviewSeq = previewEventSeq;
      try {
        const raw = await context.module.handleIntent(context.session, payload);
        if (context.epoch !== epoch || context.session !== session) {
          throw new NuxieError('staleOperation', 'The SDK session changed while this operation was pending');
        }
        const parsed = wire.parse(raw);
        const result = wire.nullable(parsed.result, wire.deepLinkResult);
        if (result?.kind === 'webClaim' && context.identityEpoch !== identityEpoch) {
          throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
        }
        if (result?.kind === 'preview' && previewEventSeq === startPreviewSeq) {
          publishPreview(wire.frozen({ status: 'active', session: result.session }));
        }
        return result;
      } catch (error) {
        if (context.epoch !== epoch || context.session !== session) {
          throw new NuxieError('staleOperation', 'The SDK session changed while this operation was pending');
        }
        const normalized = asError(error);
        if (normalized.name === 'WebFunnelError' && context.identityEpoch !== identityEpoch) {
          throw new NuxieError('staleOperation', 'The SDK session or customer changed while this operation was pending');
        }
        throw normalized;
      }
    },
    getPreviewSessionState: () => previewState,
    subscribePreviewSessionState: listener => subscribe(previewSubscribers, listener),
    onPreviewSessionStateChanged: listener => subscribe(previewListeners, listener),
    async startPreviewSession(token, options) {
      wire.text(token, 'token');
      const payload = wire.startPreviewSessionOptions(options);
      const startPreviewSeq = previewEventSeq;
      const nextSession = await invoke(async c =>
        wire.previewSession(wire.parse(await c.module.startPreviewSession(c.session, token, payload))),
      );
      if (previewEventSeq === startPreviewSeq) {
        publishPreview(wire.frozen({ status: 'active', session: nextSession }));
      }
      return nextSession;
    },
    async resetPreviewSession(resetClock = true) {
      if (typeof resetClock !== 'boolean') {
        throw new NuxieError('invalidArgument', 'resetClock must be a boolean');
      }
      const startPreviewSeq = previewEventSeq;
      const nextSession = await invoke(async c =>
        wire.previewSession(wire.parse(await c.module.resetPreviewSession(c.session, wire.json({ resetClock })))),
      );
      if (previewEventSeq === startPreviewSeq) {
        publishPreview(wire.frozen({ status: 'active', session: nextSession }));
      }
      return nextSession;
    },
    async exitPreviewSession() {
      const startPreviewSeq = previewEventSeq;
      await invoke(c => c.module.exitPreviewSession(c.session));
      if (previewEventSeq === startPreviewSeq) {
        publishPreview(INACTIVE_PREVIEW);
      }
    },
    async redeemWebClaimUrl(url, options) {
      wire.text(url, 'url');
      const payload = wire.webClaimLinkOptions(options);
      return invoke(async c => wire.webClaimRedemption(wire.parse(await c.module.redeemWebClaimUrl(c.session, url, payload))), true);
    },
    async redeemWebClaimToken(token) {
      wire.text(token, 'token');
      return invoke(async c => wire.webClaimRedemption(wire.parse(await c.module.redeemWebClaimToken(c.session, token))), true);
    },
    async prepareWebSession(request) {
      const payload = wire.webSessionRequest(request);
      return invoke(async c => wire.webSession(wire.parse(await c.module.prepareWebSession(c.session, payload))), true);
    },
    openWebSession: (async (sessionOrRequest: WebSession | WebSessionRequest): Promise<WebSession | void> => {
      if (
        sessionOrRequest &&
        typeof sessionOrRequest === 'object' &&
        'sessionId' in sessionOrRequest &&
        'sessionUrl' in sessionOrRequest
      ) {
        const payload = wire.webSessionPayload(sessionOrRequest);
        await invoke(c => c.module.openPreparedWebSession(c.session, payload), true);
        return;
      }
      const payload = wire.webSessionRequest(sessionOrRequest);
      return invoke(async c => wire.webSession(wire.parse(await c.module.openWebSession(c.session, payload))), true);
    }) as NuxieClient['openWebSession'],
    async getWebSessionStatus(sessionId) {
      wire.text(sessionId, 'sessionId');
      return invoke(async c => wire.webSessionStatus(wire.parse(await c.module.getWebSessionStatus(c.session, sessionId))), true);
    },
    async reconcilePendingWebSession() {
      await invoke(c => c.module.reconcilePendingWebSession(c.session), true);
    },
    async hasFeature(featureId, options = {}) {
      wire.text(featureId, 'featureId'); wire.positive(options.requiredBalance ?? 1);
      if (options.refresh !== undefined && typeof options.refresh !== 'boolean') throw new NuxieError('invalidArgument', 'refresh must be a boolean');
      return invoke(async c => wire.access(wire.parse(await c.module.hasFeature(c.session, featureId, wire.json(options)))), true);
    },
    async spendFeature(featureId, options = {}) {
      wire.text(featureId, 'featureId');
      const amount = options.amount ?? 1;
      wire.positive(amount);
      if (options.operation !== undefined) wire.text(options.operation, 'operation');
      const payload = options.operation === undefined ? { amount } : { amount, operation: options.operation };
      return invoke(async c => {
        const result = wire.spend(wire.parse(await c.module.spendFeature(c.session, featureId, wire.json(payload))));
        if (result.featureId !== featureId || result.amount !== amount || (options.operation !== undefined && result.operation !== options.operation)) {
          wire.invalid('Spend receipt does not match the command');
        }
        return result;
      }, true);
    },
    refreshFeatures: () => invoke(async c => wire.featureMap(wire.parse(await c.module.refreshFeatures(c.session))), true),
    restorePurchases: () => invoke(async c => wire.restore(wire.parse(await c.module.restorePurchases(c.session))), true),
    onFeatureChange: listener => subscribe(featureChanges, listener),
    onAppAction: listener => subscribe(actions, listener),
    onWebClaimRedeemed: listener => subscribe(webClaims, listener),
    onWebClaimFailed: listener => subscribe(webClaimFailures, listener),
    onError: listener => subscribe(errors, listener),
    async diagnose(): Promise<NuxieDiagnostics> {
      const currentStatus = status;
      const currentFeatures = features;
      const featureCount = Object.keys(currentFeatures.all).length;
      const configured = currentStatus.state === 'configured' && Boolean(binding && session && !stopping);
      const nativeVersion = currentStatus.state === 'configured' ? currentStatus.versions.native : null;
      const hints: string[] = [];

      let distinctId: string | null = knownIdentifiedId;
      let isIdentified = knownIdentifiedId !== null;

      if (currentStatus.state === 'unconfigured') {
        hints.push('SDK is not configured. Call nuxie.configure(...) or mount <NuxieProvider configuration={...}>.');
      } else if (currentStatus.state === 'configuring') {
        hints.push('SDK configuration is still in progress. Await nuxie.configure(...) before calling SDK APIs.');
      } else if (currentStatus.state === 'failed') {
        hints.push(`SDK configuration failed: ${currentStatus.error.message}. Verify platform API keys, network connectivity, and native build.`);
      }

      if (configured && binding && session) {
        try {
          const identity = wire.parse(await binding.module.getIdentity(session));
          distinctId = wire.string(identity.distinctId);
          isIdentified = wire.bool(identity.isIdentified);
        } catch {
          hints.push('Unable to query live native identity; falling back to cached JS identity state.');
        }
        if (!isIdentified) {
          hints.push('Customer is currently anonymous. Call nuxie.identify(userId) after sign-in to tie purchases and features to a known user.');
        }
        if (currentFeatures.state === 'unknown') {
          hints.push('Feature snapshot is still "unknown" (no profile admitted yet). Verify your API key, environment, and connectivity.');
        } else if (currentFeatures.state === 'ready' && featureCount === 0) {
          hints.push('Feature snapshot is ready with 0 features. Confirm features are published for this environment in the Nuxie dashboard.');
        }
      }

      const activeError = lastError ?? (currentStatus.state === 'failed' ? asError(currentStatus.error) : null);
      if (activeError && currentStatus.state !== 'failed') {
        hints.push(`Last recorded SDK error (${activeError.code}): ${activeError.message}`);
      }

      return wire.frozen<NuxieDiagnostics>({
        sdkVersion: WRAPPER_VERSION,
        nativeVersion,
        contract: BRIDGE_CONTRACT,
        configured,
        status: currentStatus.state,
        featureState: currentFeatures.state,
        distinctId,
        isIdentified,
        featureCount,
        lastError: activeError ? { code: activeError.code, message: activeError.message } : null,
        hints,
      });
    },
    shutdown() {
      if (stopping) return stopping;
      stopping = (async () => {
        await Promise.resolve();
        try {
          if (setup) { try { await setup; } catch { /* Failed setup has no active attachment. */ } }
          if (binding && session) await binding.module.shutdown(session);
          ++epoch; ++runtimeEpoch; ++identityEpoch; previewEventSeq = 0; previewIdentityConfirmed = true;
          knownIdentifiedId = null; pendingTransitions.length = 0; minClaimGeneration = null; lastError = null;
          detach?.(); detach = undefined; session = undefined; controller = undefined; configurationKey = undefined;
          commerceRequests.clear(); features = EMPTY; notify(snapshots, undefined);
          if (!samePreviewState(previewState, INACTIVE_PREVIEW)) {
            previewState = INACTIVE_PREVIEW;
            notify(previewSubscribers, undefined);
            notify(previewListeners, INACTIVE_PREVIEW);
          }
          setStatus(UNCONFIGURED);
        } catch (error) { throw asError(error); }
        finally { stopping = undefined; }
      })();
      return stopping;
    },
  };
  return Object.freeze(client);
}
function sameAccess(a: FeatureAccess, b: FeatureAccess) {
  return a.featureId === b.featureId && a.allowed === b.allowed && a.isMetered === b.isMetered &&
    a.unlimited === b.unlimited && a.balance === b.balance && a.endsAtMs === b.endsAtMs && a.staleAtMs === b.staleAtMs;
}
function samePreviewSession(a: PreviewSession | null, b: PreviewSession | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.sessionId === b.sessionId &&
    a.targetKind === b.targetKind &&
    a.draftId === b.draftId &&
    a.draftName === b.draftName &&
    a.draftSlug === b.draftSlug &&
    a.targetReleaseId === b.targetReleaseId &&
    a.pinMode === b.pinMode &&
    a.buildId === b.buildId &&
    a.stateGeneration === b.stateGeneration &&
    a.clockOffsetSecs === b.clockOffsetSecs &&
    a.expiresAtMs === b.expiresAtMs &&
    a.initialExperienceId === b.initialExperienceId &&
    a.lastPushedExperienceId === b.lastPushedExperienceId &&
    a.pushSeq === b.pushSeq &&
    a.deviceName === b.deviceName &&
    a.namespace === b.namespace;
}
function isPreviewRuntimeTransition(a: PreviewSessionState, b: PreviewSessionState): boolean {
  if (a.status !== b.status) return true;
  if (a.status === 'active' && b.status === 'active') {
    return a.session.sessionId !== b.session.sessionId || a.session.stateGeneration !== b.session.stateGeneration;
  }
  return false;
}
function samePreviewState(a: PreviewSessionState, b: PreviewSessionState): boolean {
  if (a === b) return true;
  if (a.status !== b.status) return false;
  if (a.status === 'inactive' && b.status === 'inactive') return true;
  if (a.status === 'active' && b.status === 'active') return samePreviewSession(a.session, b.session);
  if (a.status === 'ended' && b.status === 'ended') {
    return a.reason === b.reason && a.message === b.message && samePreviewSession(a.session, b.session);
  }
  return false;
}
function normalize(config: NuxieConfiguration) {
  const environment = config.environment ?? 'production', logLevel = config.logLevel ?? 'warning';
  if (!['production', 'development'].includes(environment) || !['verbose', 'debug', 'info', 'warning', 'error', 'none'].includes(logLevel)) throw new NuxieError('invalidArgument', 'Invalid environment or log level');
  if (config.billing && !['native', 'external'].includes(config.billing.mode)) throw new NuxieError('invalidArgument', 'Invalid billing mode');
  if (config.billing?.mode === 'external' && (typeof config.billing.controller?.purchase !== 'function' || typeof config.billing.controller?.restorePurchases !== 'function')) throw new NuxieError('invalidArgument', 'External billing requires purchase and restorePurchases functions');
  if (config.billing?.mode === 'native' && config.billing.handling !== undefined && !['full', 'observer'].includes(config.billing.handling)) throw new NuxieError('invalidArgument', 'Unknown native purchase handling mode');
  const experiencesEnabled = config.experiencesEnabled ?? true;
  const redactSensitiveData = config.redactSensitiveData ?? true;
  const testStoreEnabled = config.testStoreEnabled ?? false;
  const previewOverlayEnabled = config.previewOverlayEnabled ?? true;
  if (typeof experiencesEnabled !== 'boolean' || typeof redactSensitiveData !== 'boolean' ||
    typeof testStoreEnabled !== 'boolean' || typeof previewOverlayEnabled !== 'boolean') {
    throw new NuxieError('invalidArgument', 'Boolean configuration options must be booleans');
  }
  const previewMode = config.previewMode ?? 'automatic';
  if (!['automatic', 'enabled', 'disabled'].includes(previewMode)) {
    throw new NuxieError('invalidArgument', 'Invalid preview mode');
  }
  const previewUrlScheme = config.previewUrlScheme === undefined
    ? undefined
    : wire.text(config.previewUrlScheme, 'previewUrlScheme').trim();
  return { apiKeys: { ios: wire.text(config.apiKeys.ios, 'iOS API key'), android: wire.text(config.apiKeys.android, 'Android API key') },
    environment, logLevel, experiencesEnabled, redactSensitiveData, testStoreEnabled,
    previewMode, previewOverlayEnabled, ...(previewUrlScheme !== undefined ? { previewUrlScheme } : {}),
    purchaseHandlingMode: config.billing?.mode === 'native' ? config.billing.handling ?? 'full' : 'full', externalBilling: config.billing?.mode === 'external' };
}
