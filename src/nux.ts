import { asError, NuxieError } from './errors';
import { loadNative, type NativeBinding } from './native-module';
import {
  decodeNuxValueMap,
  encodeNuxValueMap,
  externKeyId,
  normalizeStorePurchaseStatus,
  parseExternKeyString,
  serializeNuxSource,
  serializeSessionStartPayload,
  validateTaggedNuxValue,
  type NuxCallResult,
  type NuxColorSchemeMode,
  type NuxConfiguration,
  type NuxExternCall,
  type NuxExternHandler,
  type NuxExternHandlerMap,
  type NuxIntrinsicSize,
  type NuxOutcome,
  type NuxPresentationHandle,
  type NuxSource,
  type NuxStoreConfig,
  NuxStoreError,
  type NuxStoreOffer,
  type NuxStoreProduct,
  type NuxStorePurchaseStatus,
  type NuxValue,
} from './nux-types';

interface HandlerBox {
  sendHandlers: Map<string, NuxExternHandler>;
  sourceHandlers: Map<string, NuxExternHandler>;
  updateChain: Promise<void> | null;
}

interface DrainingSession {
  readonly box: HandlerBox;
  readonly expiresAtMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface InlineSessionConfiguration extends NuxConfiguration {
  readonly onIntrinsicSizeChange?: (size: NuxIntrinsicSize) => void;
}

interface SessionRegistration {
  readonly handlers: HandlerBox;
  useDefaultAppAdapter: boolean;
  store: NuxStoreConfig;
  onOutcome?: (outcome: NuxOutcome) => void;
  onIntrinsicSizeChange?: (size: NuxIntrinsicSize) => void;
  outcome: NuxOutcome | null;
  resolveOutcome: (outcome: NuxOutcome) => void;
  outcomePromise: Promise<NuxOutcome>;
}

const MAX_DRAINING_SESSIONS = 32;
const MAX_OWNED_SESSIONS = 256;
const DRAINING_SESSION_TTL_MS = 10_000;

function normalizeHandlers(map?: NuxExternHandlerMap): Map<string, NuxExternHandler> {
  const result = new Map<string, NuxExternHandler>();
  if (!map) return result;
  for (const [rawKey, handler] of Object.entries(map)) {
    const parsed = parseExternKeyString(rawKey);
    result.set(externKeyId(parsed), handler);
  }
  return result;
}

function makeSessionId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/** @internal */
export function encodeExternResult(result: NuxCallResult): string {
  if (!result || typeof result !== 'object') {
    throw new Error('Extern handler returned a non-object result.');
  }
  switch (result.kind) {
    case 'ok':
      return JSON.stringify(
        result.value === undefined
          ? { kind: 'ok' }
          : { kind: 'ok', value: validateTaggedNuxValue(result.value) },
      );
    case 'fields':
      return JSON.stringify({
        kind: 'fields',
        fields: result.values.map(item => validateTaggedNuxValue(item)),
      });
    case 'failure':
      return JSON.stringify({
        kind: 'failure',
        code: result.code ?? 'error',
        reason: result.reason,
        message: result.message,
      });
    default:
      throw new Error(`Unsupported NuxCallResult kind: ${String((result as { kind?: unknown }).kind)}.`);
  }
}

function serializeStoreOffer(offer: NuxStoreOffer): Record<string, unknown> {
  if (!offer || typeof offer !== 'object' || typeof offer.kind !== 'string') {
    throw new Error('NuxStoreOffer requires a valid string kind.');
  }
  const out: Record<string, unknown> = { kind: offer.kind };
  if (offer.price !== undefined) out.price = String(offer.price);
  if (offer.period !== undefined) out.period = String(offer.period);
  if (offer.units !== undefined) {
    if (typeof offer.units !== 'number' || !Number.isFinite(offer.units)) {
      throw new Error('NuxStoreOffer.units must be a finite number.');
    }
    out.units = offer.units;
  }
  if (offer.periods !== undefined) {
    if (typeof offer.periods !== 'number' || !Number.isFinite(offer.periods)) {
      throw new Error('NuxStoreOffer.periods must be a finite number.');
    }
    out.periods = offer.periods;
  }
  if (offer.eligible !== undefined) out.eligible = Boolean(offer.eligible);
  return out;
}

/** @internal */
export function serializeStoreProduct(product: NuxStoreProduct): Record<string, unknown> {
  if (
    !product ||
    typeof product !== 'object' ||
    typeof product.id !== 'string' ||
    typeof product.title !== 'string' ||
    typeof product.price !== 'string'
  ) {
    throw new Error('NuxStoreProduct requires string id, title, and price fields.');
  }
  const out: Record<string, unknown> = {
    id: product.id,
    title: product.title,
    price: product.price,
  };
  if (product.period !== undefined) out.period = String(product.period);
  if (product.perMonth !== undefined) out.perMonth = String(product.perMonth);
  if (product.owned !== undefined) out.owned = Boolean(product.owned);
  if (product.offer !== undefined) out.offer = serializeStoreOffer(product.offer);
  return out;
}

/** @internal */
export function decodeOutcome(payload: Record<string, unknown>): NuxOutcome {
  const kind = payload.kind;
  if (kind === 'exited') return { kind: 'exited' };
  if (kind === 'dismissed') {
    return typeof payload.reason === 'string'
      ? { kind: 'dismissed', reason: payload.reason }
      : { kind: 'dismissed' };
  }
  return {
    kind: 'failed',
    code: typeof payload.errorCode === 'string' ? payload.errorCode : 'error',
    message: typeof payload.errorMessage === 'string' ? payload.errorMessage : 'Standalone Nux execution failed.',
  };
}

/** @internal */
export function decodeIntrinsicSize(payload: Record<string, unknown>): NuxIntrinsicSize | null {
  const { width, height } = payload;
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

export interface StandaloneNuxApi {
  preload(source: NuxSource): Promise<void>;
  present(source: NuxSource, configuration?: NuxConfiguration): Promise<NuxPresentationHandle>;
  /** @internal */
  _registerInlineSession(source: NuxSource, configuration: InlineSessionConfiguration): Promise<{
    sessionId: string;
    startPayloadJson: string;
  }>;
  /** @internal */
  _updateInlineCallbacks(sessionId: string, configuration: InlineSessionConfiguration): void;
  /** @internal */
  _updateInlineResources(sessionId: string, resources: Readonly<Record<string, NuxValue>>): Promise<void>;
  /** @internal */
  _setInlineColorScheme(sessionId: string, colorScheme: NuxColorSchemeMode): Promise<void>;
  /** @internal */
  _updateInlineHandlers(sessionId: string, configuration: NuxConfiguration): Promise<void>;
  /** @internal */
  _dismissInlineSession(sessionId: string, reason?: string): Promise<void>;
  /** @internal */
  _disposeInlineSession(sessionId: string): Promise<void>;
  /** @internal */
  _handleInlineBackPress(sessionId: string): boolean;
}

export function createStandaloneNux(load: () => Promise<NativeBinding> = loadNative): StandaloneNuxApi {
  const sessions = new Map<string, SessionRegistration>();
  const drainingSessions = new Map<string, DrainingSession>();
  const ownedSessionIds = new Set<string>();
  let bindingPromise: Promise<NativeBinding> | null = null;
  let boundModule: NativeBinding['module'] | null = null;
  let subscription: { remove(): void } | null = null;

  function recordOwnedSession(sessionId: string): void {
    ownedSessionIds.delete(sessionId);
    ownedSessionIds.add(sessionId);
    let attempts = ownedSessionIds.size;
    while (ownedSessionIds.size > MAX_OWNED_SESSIONS && attempts > 0) {
      attempts -= 1;
      const oldest = ownedSessionIds.values().next().value;
      if (oldest === undefined) break;
      ownedSessionIds.delete(oldest);
      if (sessions.has(oldest) || drainingSessions.has(oldest)) {
        ownedSessionIds.add(oldest);
      }
    }
  }

  function deleteDrainingSession(sessionId: string): void {
    const existing = drainingSessions.get(sessionId);
    if (!existing) return;
    clearTimeout(existing.timer);
    drainingSessions.delete(sessionId);
  }

  function pruneDrainingSessions(nowMs: number): void {
    for (const [id, entry] of drainingSessions) {
      if (nowMs >= entry.expiresAtMs) {
        deleteDrainingSession(id);
      }
    }
    while (drainingSessions.size > MAX_DRAINING_SESSIONS) {
      const oldest = drainingSessions.keys().next().value;
      if (oldest === undefined) break;
      deleteDrainingSession(oldest);
    }
  }

  function retainForDrainingSends(sessionId: string, registration: SessionRegistration): void {
    const box = registration.handlers;
    if (box.sendHandlers.size === 0 && box.sourceHandlers.size === 0 && box.updateChain === null) {
      return;
    }
    const nowMs = Date.now();
    pruneDrainingSessions(nowMs);
    deleteDrainingSession(sessionId);
    const timer = setTimeout(() => {
      deleteDrainingSession(sessionId);
    }, DRAINING_SESSION_TTL_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    drainingSessions.set(sessionId, { box, expiresAtMs: nowMs + DRAINING_SESSION_TTL_MS, timer });
    pruneDrainingSessions(nowMs);
  }

  async function ensureBinding(): Promise<NativeBinding> {
    if (!bindingPromise) {
      bindingPromise = load().then(binding => {
        if (boundModule !== binding.module) {
          subscription?.remove();
          boundModule = binding.module;
          subscription = binding.module.onEvent(raw => {
            handleNativeEvent(binding.module, raw);
          });
        }
        return binding;
      }).catch(error => {
        bindingPromise = null;
        throw asError(error);
      });
    }
    return bindingPromise;
  }

  function handleNativeEvent(module: NativeBinding['module'], raw: string): void {
    let parsed: { standalone?: boolean; name?: string; payload?: Record<string, unknown> };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed.standalone || !parsed.name || !parsed.payload) return;
    const payload = parsed.payload;
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    if (!sessionId || !ownedSessionIds.has(sessionId)) return;

    if (parsed.name === 'nuxOutcome') {
      const registration = sessions.get(sessionId);
      if (!registration || registration.outcome !== null) return;
      sessions.delete(sessionId);
      retainForDrainingSends(sessionId, registration);
      const outcome = decodeOutcome(payload);
      registration.outcome = outcome;
      registration.resolveOutcome(outcome);
      registration.onOutcome?.(outcome);
      return;
    }

    if (parsed.name === 'nuxExternCall') {
      void handleExternCall(module, payload);
      return;
    }

    if (parsed.name === 'nuxStoreRequest') {
      void handleStoreRequest(module, payload);
      return;
    }

    if (parsed.name === 'nuxIntrinsicSize') {
      const registration = sessions.get(sessionId);
      if (!registration || registration.outcome !== null) return;
      const size = decodeIntrinsicSize(payload);
      if (size) {
        registration.onIntrinsicSizeChange?.(size);
      }
    }
  }

  async function handleExternCall(
    module: NativeBinding['module'],
    payload: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const kind = typeof payload.kind === 'string' ? payload.kind : 'send';
    const library = typeof payload.library === 'string' && payload.library.length > 0 ? payload.library : undefined;
    const name = typeof payload.name === 'string' ? payload.name : '';
    const awaited = typeof payload.awaited === 'boolean' ? payload.awaited : kind === 'source';
    const expiresAtMs = typeof payload.expiresAtMs === 'number' ? payload.expiresAtMs : undefined;
    if (awaited && expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return;
    }

    const isFireAndForgetSend = !awaited && kind === 'send';
    const nowMs = Date.now();
    pruneDrainingSessions(nowMs);

    let box: HandlerBox | undefined = sessions.get(sessionId)?.handlers;
    if (!box && isFireAndForgetSend) {
      box = drainingSessions.get(sessionId)?.box;
    }
    if (box && box.updateChain !== null) {
      let pending: Promise<void> | null = box.updateChain;
      while (pending !== null) {
        await pending.catch(() => {});
        if (box.updateChain === pending) break;
        pending = box.updateChain;
      }
    }
    if (awaited && expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return;
    }

    let result: NuxCallResult;
    let activeBox: HandlerBox | undefined = sessions.get(sessionId)?.handlers;
    if (!activeBox && isFireAndForgetSend) {
      pruneDrainingSessions(Date.now());
      activeBox = drainingSessions.get(sessionId)?.box;
    }
    if (!activeBox) {
      result = {
        kind: 'failure',
        code: 'refused',
        reason: 'session_closed',
        message: `Standalone Nux session ${sessionId} is no longer active.`,
      };
    } else {
      const key = externKeyId({ library, name });
      const handler = awaited || kind === 'source'
        ? activeBox.sourceHandlers.get(key) ?? activeBox.sendHandlers.get(key)
        : activeBox.sendHandlers.get(key) ?? activeBox.sourceHandlers.get(key);
      if (!handler) {
        result = {
          kind: 'failure',
          code: 'refused',
          reason: 'unhandled_extern',
          message: `No JavaScript handler registered for ${key}.`,
        };
      } else {
        try {
          const args = payload.arguments ? decodeNuxValueMap(payload.arguments) : {};
          const call: NuxExternCall = { library, name, awaited, arguments: args };
          result = await handler(call);
        } catch (error) {
          result = {
            kind: 'failure',
            code: 'error',
            reason: 'handler_exception',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }

    let encodedResult: string;
    try {
      encodedResult = encodeExternResult(result);
    } catch (encodeError) {
      encodedResult = JSON.stringify({
        kind: 'failure',
        code: 'shape',
        reason: 'invalid_result',
        message: encodeError instanceof Error ? encodeError.message : String(encodeError),
      });
    }
    try {
      await module.completeNuxExternCall(requestId, encodedResult);
    } catch {
      // Native watchdog resolves any orphaned call if runtime detached.
    }
  }

  async function handleStoreRequest(
    module: NativeBinding['module'],
    payload: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const operation = typeof payload.operation === 'string' ? payload.operation : '';
    const productId = typeof payload.productId === 'string' ? payload.productId : '';
    const expiresAtMs = typeof payload.expiresAtMs === 'number' ? payload.expiresAtMs : undefined;
    if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return;
    }

    const activeBox = sessions.get(sessionId)?.handlers;
    if (activeBox && activeBox.updateChain !== null) {
      let pending: Promise<void> | null = activeBox.updateChain;
      while (pending !== null) {
        await pending.catch(() => {});
        if (activeBox.updateChain === pending) break;
        pending = activeBox.updateChain;
      }
    }
    if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return;
    }

    const registration = sessions.get(sessionId);
    const delegate = registration?.store.mode === 'custom' ? registration.store.delegate : undefined;

    if (operation === 'product') {
      let response: Record<string, unknown>;
      if (!delegate) {
        response = { found: false, errorCode: 'other', errorMessage: 'No custom NuxStoreDelegate is registered.' };
      } else {
        try {
          const product = await delegate.product(productId);
          response = product ? { found: true, product: serializeStoreProduct(product) } : { found: false };
        } catch (error) {
          response = error instanceof NuxStoreError
            ? { found: false, errorCode: error.code, errorMessage: error.message }
            : { found: false, errorCode: 'other', errorMessage: error instanceof Error ? error.message : String(error) };
        }
      }
      let responseJson: string;
      try {
        responseJson = JSON.stringify(response);
      } catch (serializeError) {
        responseJson = JSON.stringify({
          found: false,
          errorCode: 'other',
          errorMessage: serializeError instanceof Error ? serializeError.message : String(serializeError),
        });
      }
      try {
        await module.completeNuxStoreProduct(requestId, responseJson);
      } catch {}
      return;
    }

    if (operation === 'has') {
      let response: Record<string, unknown>;
      if (!delegate) {
        response = { owned: false, errorCode: 'other', errorMessage: 'No custom NuxStoreDelegate is registered.' };
      } else {
        try {
          const owned = delegate.has
            ? await delegate.has(productId)
            : Boolean((await delegate.product(productId))?.owned);
          response = { owned };
        } catch (error) {
          response = error instanceof NuxStoreError
            ? { owned: false, errorCode: error.code, errorMessage: error.message }
            : { owned: false, errorCode: 'other', errorMessage: error instanceof Error ? error.message : String(error) };
        }
      }
      try {
        await module.completeNuxStoreHas(requestId, JSON.stringify(response));
      } catch {}
      return;
    }

    if (operation === 'purchase' || operation === 'restore') {
      let status: NuxStorePurchaseStatus = 'failed';
      if (delegate) {
        try {
          const rawStatus = operation === 'purchase'
            ? await delegate.purchase(productId)
            : await delegate.restore();
          status = normalizeStorePurchaseStatus(rawStatus);
        } catch {
          status = 'failed';
        }
      }
      try {
        await module.completeNuxStoreStatus(requestId, status);
      } catch {}
    }
  }

  function registerSession(sessionId: string, configuration: InlineSessionConfiguration): SessionRegistration {
    let resolveOutcome!: (outcome: NuxOutcome) => void;
    const outcomePromise = new Promise<NuxOutcome>(resolve => {
      resolveOutcome = resolve;
    });
    const registration: SessionRegistration = {
      handlers: {
        sendHandlers: normalizeHandlers(configuration.sendHandlers),
        sourceHandlers: normalizeHandlers(configuration.sourceHandlers),
        updateChain: null,
      },
      useDefaultAppAdapter: configuration.useDefaultAppAdapter ?? true,
      store: configuration.store ?? { mode: 'default' },
      onOutcome: configuration.onOutcome,
      onIntrinsicSizeChange: configuration.onIntrinsicSizeChange,
      outcome: null,
      resolveOutcome,
      outcomePromise,
    };
    sessions.set(sessionId, registration);
    recordOwnedSession(sessionId);
    return registration;
  }

  return {
    async preload(source: NuxSource): Promise<void> {
      const sourceJson = JSON.stringify(serializeNuxSource(source));
      const { module } = await ensureBinding();
      try {
        await module.nuxPreload(sourceJson);
      } catch (error) {
        throw asError(error);
      }
    },

    async present(source: NuxSource, configuration: NuxConfiguration = {}): Promise<NuxPresentationHandle> {
      if (configuration.presentationMode === 'inline_only') {
        throw new NuxieError(
          'unsupportedOperation',
          "Modal Nux.present does not support presentationMode 'inline_only'; use <NuxView> or 'automatic'/'native_modals'.",
        );
      }
      const sessionId = makeSessionId();
      const startPayloadJson = serializeSessionStartPayload(sessionId, source, configuration);
      const { module } = await ensureBinding();
      const registration = registerSession(sessionId, configuration);
      try {
        await module.nuxPresent(startPayloadJson);
      } catch (error) {
        sessions.delete(sessionId);
        throw asError(error);
      }

      const updateResources = async (resources: Readonly<Record<string, NuxValue>>): Promise<void> => {
        if (registration.outcome !== null || Object.keys(resources).length === 0) return;
        const json = JSON.stringify(encodeNuxValueMap(resources));
        try {
          await module.nuxUpdateResources(sessionId, json);
        } catch (error) {
          throw asError(error);
        }
      };

      return {
        sessionId,
        get outcome() {
          return registration.outcome;
        },
        get onOutcome() {
          return registration.outcomePromise;
        },
        updateResources,
        async setResource(name, value) {
          await updateResources({ [name]: value });
        },
        async setColorScheme(colorScheme) {
          if (registration.outcome !== null) return;
          try {
            await module.nuxSetColorScheme(sessionId, colorScheme);
          } catch (error) {
            throw asError(error);
          }
        },
        async updateHandlers(options) {
          const box = registration.handlers;
          const previous = box.updateChain;
          let release!: () => void;
          const current = new Promise<void>(resolve => {
            release = resolve;
          });
          box.updateChain = current;
          try {
            if (previous !== null) {
              await previous.catch(() => {});
            }
            if (registration.outcome !== null) return;
            const nextSend = options.sendHandlers !== undefined
              ? normalizeHandlers(options.sendHandlers)
              : box.sendHandlers;
            const nextSource = options.sourceHandlers !== undefined
              ? normalizeHandlers(options.sourceHandlers)
              : box.sourceHandlers;
            const nextApp = options.useDefaultAppAdapter !== undefined
              ? options.useDefaultAppAdapter
              : registration.useDefaultAppAdapter;
            const nextStore = options.store !== undefined
              ? options.store
              : registration.store;
            const handlersJson = JSON.stringify({
              sendKeys: Array.from(nextSend.keys(), parseExternKeyString),
              sourceKeys: Array.from(nextSource.keys(), parseExternKeyString),
              useDefaultAppAdapter: nextApp,
              storeMode: nextStore.mode,
            });
            try {
              await module.nuxUpdateHandlers(sessionId, handlersJson);
            } catch (error) {
              throw asError(error);
            }
            box.sendHandlers = nextSend;
            box.sourceHandlers = nextSource;
            if (registration.outcome === null) {
              registration.useDefaultAppAdapter = nextApp;
              registration.store = nextStore;
            }
          } finally {
            if (box.updateChain === current) {
              box.updateChain = null;
            }
            release();
          }
        },
        async dismiss(reason?: string) {
          if (registration.outcome !== null) return;
          try {
            await module.nuxDismiss(sessionId, reason ?? null);
          } catch (error) {
            throw asError(error);
          }
        },
      };
    },

    async _registerInlineSession(source: NuxSource, configuration: InlineSessionConfiguration) {
      const sessionId = makeSessionId();
      const startPayloadJson = serializeSessionStartPayload(sessionId, source, configuration);
      const { module } = await ensureBinding();
      registerSession(sessionId, configuration);
      try {
        await module.nuxRegisterInlineSession(sessionId);
      } catch (error) {
        sessions.delete(sessionId);
        ownedSessionIds.delete(sessionId);
        throw asError(error);
      }
      return { sessionId, startPayloadJson };
    },

    _updateInlineCallbacks(sessionId: string, configuration: InlineSessionConfiguration) {
      const registration = sessions.get(sessionId);
      if (!registration) return;
      registration.handlers.sendHandlers = normalizeHandlers(configuration.sendHandlers);
      registration.handlers.sourceHandlers = normalizeHandlers(configuration.sourceHandlers);
      registration.useDefaultAppAdapter = configuration.useDefaultAppAdapter ?? true;
      registration.store = configuration.store ?? { mode: 'default' };
      registration.onOutcome = configuration.onOutcome;
      registration.onIntrinsicSizeChange = configuration.onIntrinsicSizeChange;
    },

    async _updateInlineResources(sessionId, resources) {
      if (Object.keys(resources).length === 0) return;
      const { module } = await ensureBinding();
      await module.nuxUpdateResources(sessionId, JSON.stringify(encodeNuxValueMap(resources)));
    },

    async _setInlineColorScheme(sessionId, colorScheme) {
      const { module } = await ensureBinding();
      await module.nuxSetColorScheme(sessionId, colorScheme);
    },

    async _updateInlineHandlers(sessionId, configuration) {
      const { module } = await ensureBinding();
      const sendKeys = Object.keys(configuration.sendHandlers ?? {}).map(parseExternKeyString);
      const sourceKeys = Object.keys(configuration.sourceHandlers ?? {}).map(parseExternKeyString);
      await module.nuxUpdateHandlers(
        sessionId,
        JSON.stringify({
          sendKeys,
          sourceKeys,
          useDefaultAppAdapter: configuration.useDefaultAppAdapter ?? true,
          storeMode: configuration.store?.mode ?? 'default',
        }),
      );
    },

    async _dismissInlineSession(sessionId, reason) {
      const { module } = await ensureBinding();
      await module.nuxDismiss(sessionId, reason ?? null);
    },

    async _disposeInlineSession(sessionId) {
      sessions.delete(sessionId);
      // Preserve any already-retained draining entry until its bounded TTL so
      // fire-and-forget sends emitted before an inline outcome still run when
      // onOutcome unmounts <NuxView>.
      if (!boundModule) return;
      try {
        await boundModule.nuxDisposeView(sessionId);
      } catch {}
    },

    _handleInlineBackPress(sessionId) {
      if (!boundModule) return false;
      try {
        return boundModule.nuxHandleBackPress(sessionId) === true;
      } catch {
        return false;
      }
    },
  };
}

export const Nux = createStandaloneNux();
