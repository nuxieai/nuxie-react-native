import { NuxieError } from './errors';

export interface NuxPublicKey {
  readonly id?: string;
  /** `nuxpub1:<base64>`, raw 32-byte Base64, SPKI DER Base64, or PEM text. */
  readonly key: string;
}

export type NuxCachePolicy =
  | 'cache_first_then_refresh'
  | 'network_first_with_fallback'
  | 'cache_only';

export type NuxTrustPolicy =
  | { readonly kind: 'app_bundle' }
  | {
      readonly kind: 'signed';
      readonly publicKeys: readonly NuxPublicKey[];
      readonly bundleId: string;
      readonly minimumVersion?: number;
      readonly enforceExpiration?: boolean;
      readonly clockSkewToleranceMs?: number;
      readonly enforceMonotonicVersion?: boolean;
      readonly watermarkStoragePath?: string;
      readonly antiRollbackTrustDomain?: string;
    }
  | { readonly kind: 'development'; readonly allowLoopbackHttp?: boolean }
  | { readonly kind: 'unsigned_remote_unsafe' };

export const NuxTrustPolicy = {
  appBundle(): NuxTrustPolicy {
    return { kind: 'app_bundle' };
  },
  signed(options: {
    publicKeys: readonly NuxPublicKey[];
    bundleId: string;
    minimumVersion?: number;
    enforceExpiration?: boolean;
    clockSkewToleranceMs?: number;
    enforceMonotonicVersion?: boolean;
    watermarkStoragePath?: string;
    antiRollbackTrustDomain?: string;
  }): NuxTrustPolicy {
    return { kind: 'signed', ...options };
  },
  development(options?: { allowLoopbackHttp?: boolean }): NuxTrustPolicy {
    return { kind: 'development', allowLoopbackHttp: options?.allowLoopbackHttp ?? true };
  },
  unsignedRemoteUnsafe(): NuxTrustPolicy {
    return { kind: 'unsigned_remote_unsafe' };
  },
} as const;

export type NuxSource =
  | { readonly kind: 'app_bundle'; readonly name: string }
  | { readonly kind: 'directory'; readonly path: string; readonly trust?: NuxTrustPolicy }
  | { readonly kind: 'archive'; readonly path: string; readonly trust: NuxTrustPolicy }
  | {
      readonly kind: 'remote';
      readonly url: string;
      readonly trust: NuxTrustPolicy;
      readonly cachePolicy?: NuxCachePolicy;
    };

export const NuxSource = {
  appBundle(name: string): NuxSource {
    return { kind: 'app_bundle', name };
  },
  directory(path: string, trust: NuxTrustPolicy = NuxTrustPolicy.development()): NuxSource {
    return { kind: 'directory', path, trust };
  },
  archive(path: string, trust: NuxTrustPolicy): NuxSource {
    return { kind: 'archive', path, trust };
  },
  remote(
    url: string,
    trust: NuxTrustPolicy,
    cachePolicy: NuxCachePolicy = 'cache_first_then_refresh',
  ): NuxSource {
    return { kind: 'remote', url, trust, cachePolicy };
  },
} as const;

export type NuxValue =
  | { readonly t: 'null' }
  | { readonly t: 'bool'; readonly v: boolean }
  | { readonly t: 'number'; readonly v: number }
  | { readonly t: 'string'; readonly v: string }
  | { readonly t: 'duration_ms'; readonly v: number }
  | { readonly t: 'moment_ms'; readonly v: number }
  | { readonly t: 'list'; readonly v: readonly NuxValue[] }
  | { readonly t: 'record'; readonly v: Readonly<Record<string, NuxValue>> };

const MAX_NESTING_DEPTH = 64;

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function fromObjectBounded(raw: unknown, depth: number): NuxValue {
  if (depth > MAX_NESTING_DEPTH) {
    throw new NuxieError('invalidValue', `NuxValue exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}.`);
  }
  if (raw === null || raw === undefined) return { t: 'null' };
  if (typeof raw === 'boolean') return { t: 'bool', v: raw };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new NuxieError('invalidValue', 'NuxValue.number must be finite.');
    return { t: 'number', v: raw };
  }
  if (typeof raw === 'string') return { t: 'string', v: raw };
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) throw new NuxieError('invalidValue', 'NuxValue.moment Date must be valid.');
    return { t: 'moment_ms', v: Math.trunc(ms) };
  }
  if (Array.isArray(raw)) {
    return { t: 'list', v: raw.map(item => fromObjectBounded(item, depth + 1)) };
  }
  if (typeof raw === 'object') {
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.t === 'string' && isTaggedNuxValue(candidate)) {
      return validateTaggedNuxValue(candidate, depth);
    }
    const fields: Record<string, NuxValue> = {};
    for (const [k, v] of Object.entries(candidate)) {
      setOwn(fields, k, fromObjectBounded(v, depth + 1));
    }
    return { t: 'record', v: fields };
  }
  throw new NuxieError('invalidValue', `Unsupported NuxValue type: ${typeof raw}.`);
}

function isTaggedNuxValue(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (obj.t === 'null' && keys.length === 1) return true;
  if (
    keys.length === 2 &&
    'v' in obj &&
    ['bool', 'number', 'string', 'duration_ms', 'moment_ms', 'list', 'record'].includes(obj.t as string)
  ) {
    return true;
  }
  return false;
}

export function validateTaggedNuxValue(raw: unknown, depth = 0): NuxValue {
  if (depth > MAX_NESTING_DEPTH) {
    throw new NuxieError('invalidValue', `NuxValue exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}.`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NuxieError('invalidValue', 'Expected tagged NuxValue object.');
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.t) {
    case 'null':
      return { t: 'null' };
    case 'bool':
      if (typeof obj.v !== 'boolean') throw new NuxieError('invalidValue', 'Expected boolean for NuxValue.bool.');
      return { t: 'bool', v: obj.v };
    case 'number':
      if (typeof obj.v !== 'number' || !Number.isFinite(obj.v)) {
        throw new NuxieError('invalidValue', 'Expected finite number for NuxValue.number.');
      }
      return { t: 'number', v: obj.v };
    case 'string':
      if (typeof obj.v !== 'string') throw new NuxieError('invalidValue', 'Expected string for NuxValue.string.');
      return { t: 'string', v: obj.v };
    case 'duration_ms':
      if (typeof obj.v !== 'number' || !Number.isSafeInteger(obj.v)) {
        throw new NuxieError('invalidValue', 'Expected safe integer milliseconds for NuxValue.duration_ms.');
      }
      return { t: 'duration_ms', v: obj.v };
    case 'moment_ms':
      if (typeof obj.v !== 'number' || !Number.isSafeInteger(obj.v)) {
        throw new NuxieError('invalidValue', 'Expected safe integer milliseconds for NuxValue.moment_ms.');
      }
      return { t: 'moment_ms', v: obj.v };
    case 'list':
      if (!Array.isArray(obj.v)) throw new NuxieError('invalidValue', 'Expected array for NuxValue.list.');
      return { t: 'list', v: obj.v.map(item => validateTaggedNuxValue(item, depth + 1)) };
    case 'record': {
      if (!obj.v || typeof obj.v !== 'object' || Array.isArray(obj.v)) {
        throw new NuxieError('invalidValue', 'Expected object for NuxValue.record.');
      }
      const mapped: Record<string, NuxValue> = {};
      for (const [k, v] of Object.entries(obj.v as Record<string, unknown>)) {
        setOwn(mapped, k, validateTaggedNuxValue(v, depth + 1));
      }
      return { t: 'record', v: mapped };
    }
    default:
      throw new NuxieError('invalidValue', `Unknown NuxValue tag: ${String(obj.t)}.`);
  }
}

export const NuxValue = {
  null(): NuxValue {
    return { t: 'null' };
  },
  bool(value: boolean): NuxValue {
    return { t: 'bool', v: value };
  },
  number(value: number): NuxValue {
    if (!Number.isFinite(value)) throw new NuxieError('invalidValue', 'NuxValue.number must be finite.');
    return { t: 'number', v: value };
  },
  string(value: string): NuxValue {
    return { t: 'string', v: value };
  },
  durationMilliseconds(milliseconds: number): NuxValue {
    if (!Number.isSafeInteger(milliseconds)) {
      throw new NuxieError('invalidValue', 'NuxValue.durationMilliseconds must be a safe integer.');
    }
    return { t: 'duration_ms', v: milliseconds };
  },
  momentMilliseconds(milliseconds: number): NuxValue {
    if (!Number.isSafeInteger(milliseconds)) {
      throw new NuxieError('invalidValue', 'NuxValue.momentMilliseconds must be a safe integer.');
    }
    return { t: 'moment_ms', v: milliseconds };
  },
  list(items: readonly NuxValue[]): NuxValue {
    return { t: 'list', v: items.map(item => validateTaggedNuxValue(item)) };
  },
  record(fields: Readonly<Record<string, NuxValue>>): NuxValue {
    const validated: Record<string, NuxValue> = {};
    for (const [k, v] of Object.entries(fields)) {
      setOwn(validated, k, validateTaggedNuxValue(v));
    }
    return { t: 'record', v: validated };
  },
  fromObject(raw: unknown): NuxValue {
    return fromObjectBounded(raw, 0);
  },
} as const;

export function encodeNuxValueMap(values: Readonly<Record<string, NuxValue>>): Record<string, NuxValue> {
  const result: Record<string, NuxValue> = {};
  for (const [k, v] of Object.entries(values)) {
    setOwn(result, k, validateTaggedNuxValue(v));
  }
  return result;
}

export function decodeNuxValueMap(raw: unknown): Record<string, NuxValue> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NuxieError('invalidValue', 'Expected JSON object for NuxValue map.');
  }
  const result: Record<string, NuxValue> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    setOwn(result, k, validateTaggedNuxValue(v));
  }
  return result;
}

export type NuxFailureCode = 'offline' | 'timeout' | 'refused' | 'shape' | 'error';

export interface NuxExternKey {
  readonly library?: string;
  readonly name: string;
}

export function externKeyId(key: NuxExternKey): string {
  return key.library && key.library.length > 0 ? `${key.library}::${key.name}` : key.name;
}

export function parseExternKeyString(key: string): NuxExternKey {
  const trimmed = key.trim();
  if (!trimmed) {
    throw new NuxieError('invalidArgument', 'Extern handler key must not be empty.');
  }
  const idx = trimmed.indexOf('::');
  if (idx === -1) return { name: trimmed };
  const library = trimmed.slice(0, idx);
  const name = trimmed.slice(idx + 2);
  if (!library || !name) {
    throw new NuxieError('invalidArgument', `Invalid library-qualified extern key: '${key}'.`);
  }
  return { library, name };
}

export interface NuxExternCall {
  readonly library?: string;
  readonly name: string;
  readonly awaited: boolean;
  readonly arguments: Readonly<Record<string, NuxValue>>;
}

export type NuxCallResult =
  | { readonly kind: 'ok'; readonly value?: NuxValue }
  | { readonly kind: 'fields'; readonly values: readonly NuxValue[] }
  | { readonly kind: 'failure'; readonly code?: NuxFailureCode; readonly reason: string; readonly message: string };

export const NuxCallResult = {
  ok(value?: NuxValue): NuxCallResult {
    return value === undefined ? { kind: 'ok' } : { kind: 'ok', value };
  },
  fields(values: readonly NuxValue[]): NuxCallResult {
    return { kind: 'fields', values };
  },
  failure(reason: string, message: string, code: NuxFailureCode = 'error'): NuxCallResult {
    return { kind: 'failure', code, reason, message };
  },
} as const;

export type NuxExternHandler = (call: NuxExternCall) => NuxCallResult | Promise<NuxCallResult>;

/** Map keyed by `"<name>"` or library-qualified `"<library>::<name>"` (e.g. `"acme/account::profile"`). */
export type NuxExternHandlerMap = Readonly<Record<string, NuxExternHandler>>;

export type NuxPresentationMode = 'automatic' | 'inline_only' | 'native_modals';

export type NuxColorSchemeMode = 'system' | 'light' | 'dark';

export type NuxStoreOfferKind = 'free_trial' | 'pay_as_you_go' | 'pay_up_front';

export interface NuxStoreOffer {
  readonly kind: NuxStoreOfferKind;
  readonly price?: string;
  readonly period?: string;
  readonly units?: number;
  readonly periods?: number;
  readonly eligible?: boolean;
}

export interface NuxStoreProduct {
  readonly id: string;
  readonly title: string;
  readonly price: string;
  readonly period?: string;
  readonly perMonth?: string;
  readonly owned?: boolean;
  readonly offer?: NuxStoreOffer;
}

export type NuxStorePurchaseStatus = 'completed' | 'canceled' | 'failed' | 'pending';

export type NuxStoreErrorCode = 'offline' | 'timeout' | 'other';

export class NuxStoreError extends Error {
  constructor(readonly code: NuxStoreErrorCode, message: string) {
    super(message);
    this.name = 'NuxStoreError';
  }
  static offline(message = "You're offline."): NuxStoreError {
    return new NuxStoreError('offline', message);
  }
  static timeout(message = 'The store did not answer in time.'): NuxStoreError {
    return new NuxStoreError('timeout', message);
  }
  static other(message: string): NuxStoreError {
    return new NuxStoreError('other', message);
  }
}

export interface NuxStoreDelegate {
  product(id: string): NuxStoreProduct | null | Promise<NuxStoreProduct | null>;
  purchase(productId: string): NuxStorePurchaseStatus | Promise<NuxStorePurchaseStatus>;
  restore(): NuxStorePurchaseStatus | Promise<NuxStorePurchaseStatus>;
  has?(id: string): boolean | Promise<boolean>;
}

export type NuxStoreConfig =
  | { readonly mode: 'default' }
  | { readonly mode: 'disabled' }
  | { readonly mode: 'custom'; readonly delegate: NuxStoreDelegate };

export const NuxStoreConfig = {
  nativeDefault(): NuxStoreConfig {
    return { mode: 'default' };
  },
  disabled(): NuxStoreConfig {
    return { mode: 'disabled' };
  },
  custom(delegate: NuxStoreDelegate): NuxStoreConfig {
    return { mode: 'custom', delegate };
  },
} as const;

export type NuxOutcome =
  | { readonly kind: 'exited' }
  | { readonly kind: 'dismissed'; readonly reason?: string }
  | { readonly kind: 'failed'; readonly code: string; readonly message: string };

export interface NuxConfiguration {
  readonly resources?: Readonly<Record<string, NuxValue>>;
  readonly startEvent?: string;
  readonly startArguments?: Readonly<Record<string, NuxValue>>;
  readonly presentationMode?: NuxPresentationMode;
  readonly colorScheme?: NuxColorSchemeMode;
  readonly persistencePath?: string;
  readonly useDefaultAppAdapter?: boolean;
  readonly store?: NuxStoreConfig;
  readonly sendHandlers?: NuxExternHandlerMap;
  readonly sourceHandlers?: NuxExternHandlerMap;
  readonly onOutcome?: (outcome: NuxOutcome) => void;
}

export interface NuxPresentationHandle {
  readonly sessionId: string;
  readonly outcome: NuxOutcome | null;
  readonly onOutcome: Promise<NuxOutcome>;
  updateResources(resources: Readonly<Record<string, NuxValue>>): Promise<void>;
  setResource(name: string, value: NuxValue): Promise<void>;
  setColorScheme(colorScheme: NuxColorSchemeMode): Promise<void>;
  updateHandlers(options: {
    sendHandlers?: NuxExternHandlerMap;
    sourceHandlers?: NuxExternHandlerMap;
    useDefaultAppAdapter?: boolean;
    store?: NuxStoreConfig;
  }): Promise<void>;
  dismiss(reason?: string): Promise<void>;
}

export interface NuxIntrinsicSize {
  readonly width: number;
  readonly height: number;
}

export interface NuxViewRef {
  updateResources(resources: Readonly<Record<string, NuxValue>>): Promise<void>;
  setResource(name: string, value: NuxValue): Promise<void>;
  setColorScheme(colorScheme: NuxColorSchemeMode): Promise<void>;
  dismiss(reason?: string): Promise<void>;
}

const VALID_CACHE_POLICIES: ReadonlySet<string> = new Set<NuxCachePolicy>([
  'cache_first_then_refresh',
  'network_first_with_fallback',
  'cache_only',
]);

const VALID_PRESENTATION_MODES: ReadonlySet<string> = new Set<NuxPresentationMode>([
  'automatic',
  'inline_only',
  'native_modals',
]);

const VALID_COLOR_SCHEMES: ReadonlySet<string> = new Set<NuxColorSchemeMode>([
  'system',
  'light',
  'dark',
]);

const VALID_STORE_PURCHASE_STATUSES: ReadonlySet<string> = new Set<NuxStorePurchaseStatus>([
  'completed',
  'canceled',
  'failed',
  'pending',
]);

export function validateCachePolicy(value: unknown): NuxCachePolicy {
  if (typeof value !== 'string' || !VALID_CACHE_POLICIES.has(value)) {
    throw new NuxieError('invalidArgument', `Unknown NuxCachePolicy '${String(value)}'.`);
  }
  return value as NuxCachePolicy;
}

export function validatePresentationMode(value: unknown): NuxPresentationMode {
  if (typeof value !== 'string' || !VALID_PRESENTATION_MODES.has(value)) {
    throw new NuxieError('invalidArgument', `Unknown NuxPresentationMode '${String(value)}'.`);
  }
  return value as NuxPresentationMode;
}

export function validateColorSchemeMode(value: unknown): NuxColorSchemeMode {
  if (typeof value !== 'string' || !VALID_COLOR_SCHEMES.has(value)) {
    throw new NuxieError('invalidArgument', `Unknown NuxColorSchemeMode '${String(value)}'.`);
  }
  return value as NuxColorSchemeMode;
}

export function normalizeStorePurchaseStatus(value: unknown): NuxStorePurchaseStatus {
  if (typeof value === 'string' && VALID_STORE_PURCHASE_STATUSES.has(value)) {
    return value as NuxStorePurchaseStatus;
  }
  return 'failed';
}

function isPlausiblePublicKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('nuxpub1:')) {
    const body = trimmed.slice('nuxpub1:'.length);
    return body.length > 0 && /^[A-Za-z0-9+/=_-]+$/.test(body);
  }
  if (trimmed.includes('-----BEGIN ') && trimmed.includes('-----END ')) {
    return true;
  }
  return trimmed.length >= 43 && /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed);
}

export function validateTrustPolicy(policy: NuxTrustPolicy): Record<string, unknown> {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new NuxieError('invalidTrustPolicy', 'Missing NuxTrustPolicy.');
  }
  switch (policy.kind) {
    case 'app_bundle':
      return { kind: 'app_bundle' };
    case 'development':
      return { kind: 'development', allowLoopbackHttp: policy.allowLoopbackHttp ?? true };
    case 'unsigned_remote_unsafe':
      return { kind: 'unsigned_remote_unsafe' };
    case 'signed': {
      if (!Array.isArray(policy.publicKeys) || policy.publicKeys.length < 1 || policy.publicKeys.length > 16) {
        throw new NuxieError('invalidTrustPolicy', 'Signed trust policy requires between 1 and 16 pinned public keys.');
      }
      for (const k of policy.publicKeys) {
        if (!k || typeof k !== 'object' || !isPlausiblePublicKey(k.key)) {
          throw new NuxieError('invalidPublicKey', 'Pinned public key text is invalid or empty.');
        }
      }
      if (typeof policy.bundleId !== 'string' || !policy.bundleId.trim()) {
        throw new NuxieError('invalidTrustPolicy', 'Signed trust policy requires a non-empty bundleId.');
      }
      if (
        policy.minimumVersion !== undefined &&
        (!Number.isSafeInteger(policy.minimumVersion) || policy.minimumVersion < 1)
      ) {
        throw new NuxieError('invalidTrustPolicy', 'minimumVersion must be a safe integer >= 1.');
      }
      if (
        policy.clockSkewToleranceMs !== undefined &&
        (
          typeof policy.clockSkewToleranceMs !== 'number' ||
          !Number.isFinite(policy.clockSkewToleranceMs) ||
          policy.clockSkewToleranceMs < 0 ||
          policy.clockSkewToleranceMs > Number.MAX_SAFE_INTEGER
        )
      ) {
        throw new NuxieError('invalidTrustPolicy', 'clockSkewToleranceMs must be a finite number in [0, MAX_SAFE_INTEGER].');
      }
      if (
        policy.antiRollbackTrustDomain !== undefined &&
        typeof policy.antiRollbackTrustDomain !== 'string'
      ) {
        throw new NuxieError('invalidTrustPolicy', 'antiRollbackTrustDomain must be a string.');
      }
      if (
        policy.watermarkStoragePath !== undefined &&
        typeof policy.watermarkStoragePath !== 'string'
      ) {
        throw new NuxieError('invalidTrustPolicy', 'watermarkStoragePath must be a string.');
      }
      return {
        kind: 'signed',
        publicKeys: policy.publicKeys.map(k => (k.id ? { id: k.id, key: k.key } : { key: k.key })),
        bundleId: policy.bundleId,
        ...(policy.minimumVersion !== undefined ? { minimumVersion: policy.minimumVersion } : {}),
        enforceExpiration: policy.enforceExpiration ?? true,
        clockSkewToleranceMs: policy.clockSkewToleranceMs ?? 300_000,
        enforceMonotonicVersion: policy.enforceMonotonicVersion ?? false,
        ...(policy.watermarkStoragePath ? { watermarkStoragePath: policy.watermarkStoragePath } : {}),
        ...(policy.antiRollbackTrustDomain ? { antiRollbackTrustDomain: policy.antiRollbackTrustDomain } : {}),
      };
    }
    default:
      throw new NuxieError(
        'invalidTrustPolicy',
        `Unknown NuxTrustPolicy kind '${String((policy as { kind?: unknown }).kind)}'.`,
      );
  }
}

export function serializeNuxSource(source: NuxSource): Record<string, unknown> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new NuxieError('invalidArgument', 'Missing NuxSource.');
  }
  switch (source.kind) {
    case 'app_bundle':
      if (typeof source.name !== 'string' || !source.name.trim()) {
        throw new NuxieError('invalidArgument', 'app_bundle name must not be empty.');
      }
      return { kind: 'app_bundle', name: source.name, trust: { kind: 'app_bundle' } };
    case 'directory':
      if (typeof source.path !== 'string' || !source.path.trim()) {
        throw new NuxieError('invalidArgument', 'directory path must not be empty.');
      }
      return {
        kind: 'directory',
        path: source.path,
        trust: validateTrustPolicy(source.trust ?? NuxTrustPolicy.development()),
      };
    case 'archive':
      if (typeof source.path !== 'string' || !source.path.trim()) {
        throw new NuxieError('invalidArgument', 'archive path must not be empty.');
      }
      return {
        kind: 'archive',
        path: source.path,
        trust: validateTrustPolicy(source.trust),
      };
    case 'remote': {
      let parsed: URL;
      try {
        parsed = new URL(source.url);
      } catch {
        throw new NuxieError('invalidURL', `Invalid remote NuxSource URL: '${String(source.url)}'.`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new NuxieError('invalidURL', 'Remote NuxSource URL must use http or https.');
      }
      const trust = validateTrustPolicy(source.trust);
      if (parsed.protocol === 'http:' && trust.kind === 'development' && trust.allowLoopbackHttp === false) {
        throw new NuxieError('invalidURL', 'Loopback HTTP is disabled by NuxTrustPolicy.development({ allowLoopbackHttp: false }).');
      }
      return {
        kind: 'remote',
        url: source.url,
        trust,
        cachePolicy: validateCachePolicy(source.cachePolicy ?? 'cache_first_then_refresh'),
      };
    }
    default:
      throw new NuxieError(
        'invalidArgument',
        `Unsupported NuxSource kind '${String((source as { kind?: unknown }).kind)}'.`,
      );
  }
}

export function serializeSessionStartPayload(
  sessionId: string,
  source: NuxSource,
  configuration: NuxConfiguration,
): string {
  const sendKeys = Object.keys(configuration.sendHandlers ?? {}).map(parseExternKeyString);
  const sourceKeys = Object.keys(configuration.sourceHandlers ?? {}).map(parseExternKeyString);
  const storeMode = configuration.store?.mode ?? 'default';
  return JSON.stringify({
    sessionId,
    source: serializeNuxSource(source),
    resources: encodeNuxValueMap(configuration.resources ?? {}),
    ...(configuration.startEvent ? { startEvent: configuration.startEvent } : {}),
    startArguments: encodeNuxValueMap(configuration.startArguments ?? {}),
    presentationMode: validatePresentationMode(configuration.presentationMode ?? 'automatic'),
    colorScheme: validateColorSchemeMode(configuration.colorScheme ?? 'system'),
    ...(configuration.persistencePath ? { persistencePath: configuration.persistencePath } : {}),
    useDefaultAppAdapter: configuration.useDefaultAppAdapter ?? true,
    storeMode,
    sendKeys,
    sourceKeys,
  });
}
