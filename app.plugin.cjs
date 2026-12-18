/**
 * Expo Config Plugin for @nuxie/react-native.
 *
 * Zero-config by default: `withNuxie(config)` returns `config` untouched because
 * Nuxie autolinks in Expo development builds without native mutations.
 *
 * Optionally accepts declarative Web2App deep-link configuration:
 * `{ urlScheme?: string, associatedDomains?: string[], androidAppLinksHosts?: string[] }`.
 * Public API keys always belong in JavaScript (`NuxieProvider` / `nuxie.configure()`).
 */

const ALLOWED_OPTIONS = new Set(['urlScheme', 'associatedDomains', 'androidAppLinksHosts']);
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const HOST_PATTERN = /^(?:\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

function normalizeUrlScheme(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Nuxie config plugin option "urlScheme" must be a non-empty string.');
  }
  const trimmed = raw.trim().replace(/:\/\/$/, '');
  if (!trimmed || !SCHEME_PATTERN.test(trimmed)) {
    throw new Error(`Nuxie config plugin option "urlScheme" is invalid: ${JSON.stringify(raw)}.`);
  }
  return trimmed;
}

function normalizeAssociatedDomains(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('Nuxie config plugin option "associatedDomains" must be an array of domain strings.');
  }
  const result = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new Error('Nuxie config plugin option "associatedDomains" entries must be non-empty strings.');
    }
    const trimmed = entry.trim();
    if (!trimmed || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/')) {
      throw new Error(`Nuxie config plugin option "associatedDomains" contains invalid entry: ${JSON.stringify(entry)}.`);
    }
    const normalized = trimmed.includes(':') ? trimmed : `applinks:${trimmed}`;
    const colonIndex = normalized.indexOf(':');
    const service = normalized.slice(0, colonIndex);
    const domain = normalized.slice(colonIndex + 1);
    if (!service || !domain) {
      throw new Error(`Nuxie config plugin option "associatedDomains" contains invalid entry: ${JSON.stringify(entry)}.`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeAndroidAppLinksHosts(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('Nuxie config plugin option "androidAppLinksHosts" must be an array of host strings.');
  }
  const result = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new Error('Nuxie config plugin option "androidAppLinksHosts" entries must be non-empty strings.');
    }
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/') || !HOST_PATTERN.test(trimmed)) {
      throw new Error(`Nuxie config plugin option "androidAppLinksHosts" contains invalid host: ${JSON.stringify(entry)}.`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function mergeScheme(existing, scheme) {
  if (existing === undefined || existing === null || existing === '') {
    return scheme;
  }
  if (typeof existing === 'string') {
    return existing === scheme ? existing : [existing, scheme];
  }
  if (Array.isArray(existing)) {
    return existing.includes(scheme) ? existing.slice() : [...existing, scheme];
  }
  return scheme;
}

function existingAppLinkHosts(intentFilters) {
  const hosts = new Set();
  for (const filter of intentFilters) {
    if (!filter || typeof filter !== 'object') continue;
    const action = typeof filter.action === 'string' ? filter.action.toUpperCase() : '';
    if (action !== 'VIEW' && action !== 'ANDROID.INTENT.ACTION.VIEW') continue;
    if (filter.autoVerify !== true) continue;
    const dataItems = Array.isArray(filter.data) ? filter.data : filter.data ? [filter.data] : [];
    for (const item of dataItems) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.scheme === 'string' && item.scheme.toLowerCase() === 'https' && typeof item.host === 'string') {
        hosts.add(item.host.toLowerCase());
      }
    }
  }
  return hosts;
}

module.exports = function withNuxie(config, options = {}) {
  if (options === undefined || options === null) {
    return config;
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Nuxie config plugin options must be an object.');
  }
  const keys = Object.keys(options);
  if (keys.length === 0) {
    return config;
  }
  const unknownKeys = keys.filter(key => !ALLOWED_OPTIONS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `Unknown Nuxie config plugin option(s): ${unknownKeys.join(', ')}. ` +
      'Allowed options are urlScheme, associatedDomains, and androidAppLinksHosts. ' +
      'Pass public API keys to NuxieProvider or nuxie.configure() in JavaScript.',
    );
  }

  const hasUrlScheme = options.urlScheme !== undefined;
  const hasAssociatedDomains = options.associatedDomains !== undefined;
  const hasAndroidHosts = options.androidAppLinksHosts !== undefined;
  if (!hasUrlScheme && !hasAssociatedDomains && !hasAndroidHosts) {
    return config;
  }

  const scheme = hasUrlScheme ? normalizeUrlScheme(options.urlScheme) : undefined;
  const domains = hasAssociatedDomains ? normalizeAssociatedDomains(options.associatedDomains) : undefined;
  const androidHosts = hasAndroidHosts ? normalizeAndroidAppLinksHosts(options.androidAppLinksHosts) : undefined;

  const next = { ...config };

  if (scheme !== undefined) {
    next.scheme = mergeScheme(config.scheme, scheme);
  }

  if (domains !== undefined && domains.length > 0) {
    const existingIos = config.ios && typeof config.ios === 'object' ? config.ios : {};
    const existingDomains = Array.isArray(existingIos.associatedDomains) ? existingIos.associatedDomains : [];
    const mergedDomains = [...existingDomains];
    for (const domain of domains) {
      if (!mergedDomains.includes(domain)) {
        mergedDomains.push(domain);
      }
    }
    next.ios = {
      ...existingIos,
      associatedDomains: mergedDomains,
    };
  }

  if (androidHosts !== undefined && androidHosts.length > 0) {
    const existingAndroid = config.android && typeof config.android === 'object' ? config.android : {};
    const existingFilters = Array.isArray(existingAndroid.intentFilters) ? existingAndroid.intentFilters : [];
    const coveredHosts = existingAppLinkHosts(existingFilters);
    const missingHosts = androidHosts.filter(host => !coveredHosts.has(host));
    const mergedFilters = missingHosts.length > 0
      ? [
          ...existingFilters,
          {
            action: 'VIEW',
            autoVerify: true,
            data: missingHosts.map(host => ({ scheme: 'https', host })),
            category: ['BROWSABLE', 'DEFAULT'],
          },
        ]
      : existingFilters.slice();
    next.android = {
      ...existingAndroid,
      intentFilters: mergedFilters,
    };
  }

  return next;
};
