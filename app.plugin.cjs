/**
 * Expo Config Plugin for @nuxie/react-native.
 *
 * Zero-config by default: `withNuxie(config)` returns `config` untouched because
 * Nuxie autolinks in Expo development builds without native mutations.
 *
 * Optionally accepts declarative Web2App deep-link configuration:
 * `{ urlScheme?: string, associatedDomains?: string[], androidAppLinksHosts?: string[] }`.
 *
 * For Host-App QR Code Preview Links, use `withNuxiePreview` (also exported at
 * `@nuxie/react-native/preview-plugin`) to register the custom URL scheme
 * (`CFBundleURLTypes` + Android `<intent-filter>` for `nuxie-preview`) and
 * optional Universal Links / Android App Links for `<subdomain>.nuxie.app`.
 *
 * Public API keys always belong in JavaScript (`NuxieProvider` / `nuxie.configure()`).
 */

const ALLOWED_OPTIONS = new Set(['urlScheme', 'associatedDomains', 'androidAppLinksHosts']);
const ALLOWED_PREVIEW_OPTIONS = new Set([
  'scheme',
  'urlScheme',
  'previewSubdomain',
  'associatedDomains',
  'androidPlatformId',
]);
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const PREVIEW_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{1,31}$/;
const BLOCKED_PREVIEW_SCHEMES = new Set([
  'http',
  'https',
  'javascript',
  'data',
  'vbscript',
  'file',
  'content',
  'blob',
  'about',
  'intent',
  'android-app',
  'package',
  'nuxie-preview',
]);
const SUBDOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PLATFORM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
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

function normalizePreviewScheme(raw, optionName = 'scheme') {
  if (typeof raw !== 'string') {
    throw new Error(`Nuxie preview config plugin option "${optionName}" must be a non-empty string.`);
  }
  const normalized = raw.trim().replace(/:\/\/$/, '').toLowerCase();
  if (!normalized || !PREVIEW_SCHEME_PATTERN.test(normalized)) {
    throw new Error(`Nuxie preview config plugin option "${optionName}" is invalid: ${JSON.stringify(raw)}.`);
  }
  if (BLOCKED_PREVIEW_SCHEMES.has(normalized)) {
    throw new Error(`Nuxie preview config plugin option "${optionName}" cannot use reserved scheme ${JSON.stringify(normalized)}.`);
  }
  return normalized;
}

function normalizePreviewSubdomainHost(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Nuxie preview config plugin option "previewSubdomain" must be a non-empty string.');
  }
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/')) {
    throw new Error(`Nuxie preview config plugin option "previewSubdomain" is invalid: ${JSON.stringify(raw)}.`);
  }
  if (trimmed.endsWith('.nuxie.app')) {
    trimmed = trimmed.slice(0, -'.nuxie.app'.length);
  }
  if (!SUBDOMAIN_LABEL_PATTERN.test(trimmed)) {
    throw new Error(`Nuxie preview config plugin option "previewSubdomain" is invalid: ${JSON.stringify(raw)}.`);
  }
  return `${trimmed}.nuxie.app`;
}

function normalizeAndroidPlatformId(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Nuxie preview config plugin option "androidPlatformId" must be a non-empty string.');
  }
  const trimmed = raw.trim();
  if (!PLATFORM_ID_PATTERN.test(trimmed)) {
    throw new Error(`Nuxie preview config plugin option "androidPlatformId" is invalid: ${JSON.stringify(raw)}.`);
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

function hasPreviewCustomSchemeFilter(intentFilters, scheme) {
  for (const filter of intentFilters) {
    if (!filter || typeof filter !== 'object') continue;
    const action = typeof filter.action === 'string' ? filter.action.toUpperCase() : '';
    if (action !== 'VIEW' && action !== 'ANDROID.INTENT.ACTION.VIEW') continue;
    const categories = Array.isArray(filter.category)
      ? filter.category.map(c => (typeof c === 'string' ? c.toUpperCase() : ''))
      : typeof filter.category === 'string'
        ? [filter.category.toUpperCase()]
        : [];
    const hasBrowsable = categories.includes('BROWSABLE') || categories.includes('ANDROID.INTENT.CATEGORY.BROWSABLE');
    const hasDefault = categories.includes('DEFAULT') || categories.includes('ANDROID.INTENT.CATEGORY.DEFAULT');
    if (!hasBrowsable || !hasDefault) continue;
    const dataItems = Array.isArray(filter.data) ? filter.data : filter.data ? [filter.data] : [];
    for (const item of dataItems) {
      if (!item || typeof item !== 'object') continue;
      const itemScheme = typeof item.scheme === 'string' ? item.scheme.toLowerCase() : '';
      const itemHost = typeof item.host === 'string' ? item.host.toLowerCase() : '';
      if (itemScheme === scheme && (itemHost === '' || itemHost === 'nuxie-preview')) {
        return true;
      }
    }
  }
  return false;
}

function hasPreviewAppLinkFilter(intentFilters, host, pathSpec) {
  for (const filter of intentFilters) {
    if (!filter || typeof filter !== 'object') continue;
    const action = typeof filter.action === 'string' ? filter.action.toUpperCase() : '';
    if (action !== 'VIEW' && action !== 'ANDROID.INTENT.ACTION.VIEW') continue;
    if (filter.autoVerify !== true) continue;
    const dataItems = Array.isArray(filter.data) ? filter.data : filter.data ? [filter.data] : [];
    for (const item of dataItems) {
      if (!item || typeof item !== 'object') continue;
      const itemScheme = typeof item.scheme === 'string' ? item.scheme.toLowerCase() : '';
      const itemHost = typeof item.host === 'string' ? item.host.toLowerCase() : '';
      if (itemScheme !== 'https' || itemHost !== host) continue;
      if (!item.path && !item.pathPrefix && !item.pathPattern) return true;
      if (pathSpec.path && item.path === pathSpec.path) return true;
      if (pathSpec.pathPrefix && item.pathPrefix === pathSpec.pathPrefix) return true;
    }
  }
  return false;
}

function mergeIosAssociatedDomains(config, domains) {
  if (!domains || domains.length === 0) return config.ios;
  const existingIos = config.ios && typeof config.ios === 'object' ? config.ios : {};
  const existingDomains = Array.isArray(existingIos.associatedDomains) ? existingIos.associatedDomains : [];
  const mergedDomains = [...existingDomains];
  for (const domain of domains) {
    if (!mergedDomains.includes(domain)) {
      mergedDomains.push(domain);
    }
  }
  return {
    ...existingIos,
    associatedDomains: mergedDomains,
  };
}

function withNuxie(config, options = {}) {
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
    next.ios = mergeIosAssociatedDomains(config, domains);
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
}

function inferExistingConfigScheme(config) {
  if (typeof config?.scheme === 'string' && config.scheme.trim()) {
    return config.scheme.trim();
  }
  if (Array.isArray(config?.scheme)) {
    const first = config.scheme.find(entry => typeof entry === 'string' && entry.trim());
    if (first) return first.trim();
  }
  return undefined;
}

/**
 * Expo Config Plugin for Host-App QR Code Preview Links.
 *
 * Configures:
 * - Custom URL scheme in `config.scheme` (mapped by Expo Prebuild to iOS `CFBundleURLTypes` / `CFBundleURLSchemes`)
 * - Android `<intent-filter>` (`VIEW`, `BROWSABLE`, `DEFAULT`, `{ scheme, host: 'nuxie-preview' }`)
 * - Optional iOS `associatedDomains` (`applinks:<previewSubdomain>.nuxie.app`) and Android `autoVerify` App Links filter
 */
function withNuxiePreview(config, options = {}) {
  if (options === undefined || options === null) {
    options = {};
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Nuxie preview config plugin options must be an object.');
  }
  const unknownKeys = Object.keys(options).filter(key => !ALLOWED_PREVIEW_OPTIONS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `Unknown Nuxie preview config plugin option(s): ${unknownKeys.join(', ')}. ` +
      'Allowed options are scheme, urlScheme, previewSubdomain, associatedDomains, and androidPlatformId.',
    );
  }

  let scheme;
  if (options.scheme !== undefined && options.urlScheme !== undefined) {
    const fromScheme = normalizePreviewScheme(options.scheme, 'scheme');
    const fromUrlScheme = normalizePreviewScheme(options.urlScheme, 'urlScheme');
    if (fromScheme !== fromUrlScheme) {
      throw new Error('Nuxie preview config plugin options "scheme" and "urlScheme" must match when both are provided.');
    }
    scheme = fromScheme;
  } else if (options.scheme !== undefined) {
    scheme = normalizePreviewScheme(options.scheme, 'scheme');
  } else if (options.urlScheme !== undefined) {
    scheme = normalizePreviewScheme(options.urlScheme, 'urlScheme');
  } else {
    const inferred = inferExistingConfigScheme(config);
    if (inferred !== undefined) {
      scheme = normalizePreviewScheme(inferred, 'scheme');
    }
  }

  const previewHost = options.previewSubdomain !== undefined
    ? normalizePreviewSubdomainHost(options.previewSubdomain)
    : undefined;
  const extraDomains = options.associatedDomains !== undefined
    ? normalizeAssociatedDomains(options.associatedDomains)
    : [];
  const androidPlatformId = options.androidPlatformId !== undefined
    ? normalizeAndroidPlatformId(options.androidPlatformId)
    : undefined;

  if (androidPlatformId !== undefined && previewHost === undefined) {
    throw new Error('Nuxie preview config plugin option "androidPlatformId" requires "previewSubdomain".');
  }
  if (scheme === undefined && previewHost === undefined && extraDomains.length === 0) {
    throw new Error(
      'Nuxie preview config plugin requires a custom URL "scheme" (or an existing Expo config "scheme") or "previewSubdomain".',
    );
  }

  const next = { ...config };

  if (scheme !== undefined) {
    next.scheme = mergeScheme(config.scheme, scheme);
  }

  const allAssociatedDomains = [];
  if (previewHost !== undefined) {
    allAssociatedDomains.push(`applinks:${previewHost}`);
  }
  for (const domain of extraDomains) {
    if (!allAssociatedDomains.includes(domain)) {
      allAssociatedDomains.push(domain);
    }
  }
  if (allAssociatedDomains.length > 0) {
    next.ios = mergeIosAssociatedDomains(config, allAssociatedDomains);
  }

  const existingAndroid = config.android && typeof config.android === 'object' ? config.android : {};
  const existingFilters = Array.isArray(existingAndroid.intentFilters) ? existingAndroid.intentFilters : [];
  const mergedFilters = existingFilters.slice();

  if (scheme !== undefined && !hasPreviewCustomSchemeFilter(mergedFilters, scheme)) {
    mergedFilters.push({
      action: 'VIEW',
      data: [{ scheme, host: 'nuxie-preview' }],
      category: ['BROWSABLE', 'DEFAULT'],
    });
  }

  if (previewHost !== undefined) {
    const pathSpec = androidPlatformId !== undefined
      ? { path: `/nuxie-preview/${androidPlatformId}` }
      : { pathPrefix: '/nuxie-preview/' };
    if (!hasPreviewAppLinkFilter(mergedFilters, previewHost, pathSpec)) {
      mergedFilters.push({
        action: 'VIEW',
        autoVerify: true,
        data: [{ scheme: 'https', host: previewHost, ...pathSpec }],
        category: ['BROWSABLE', 'DEFAULT'],
      });
    }
  }

  if (scheme !== undefined || previewHost !== undefined) {
    next.android = {
      ...existingAndroid,
      intentFilters: mergedFilters,
    };
  }

  return next;
}

withNuxie.withNuxiePreview = withNuxiePreview;

module.exports = withNuxie;
