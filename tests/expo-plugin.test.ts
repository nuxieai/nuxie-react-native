import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const withNuxie = require('../app.plugin.cjs') as ((
  config: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Record<string, unknown>) & {
  withNuxiePreview: (
    config: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Record<string, unknown>;
};
const previewPluginEntry = require('../preview.plugin.cjs') as (
  config: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Record<string, unknown>;

describe('Expo Config Plugin (app.plugin.cjs)', () => {
  test('preserves exact zero-config identity when called without options or empty options', () => {
    const config = { name: 'Consumer', slug: 'consumer' };
    expect(withNuxie(config)).toBe(config);
    expect(withNuxie(config, {})).toBe(config);
    expect(withNuxie(withNuxie(config))).toBe(config);
  });

  test('configures Web2App urlScheme, iOS associatedDomains, and Android App Links idempotently', () => {
    const base = {
      name: 'Consumer',
      slug: 'consumer',
      scheme: 'existingapp',
      ios: { associatedDomains: ['webcredentials:auth.example.com'] },
      android: {
        intentFilters: [
          {
            action: 'VIEW',
            data: [{ scheme: 'existingapp' }],
            category: ['BROWSABLE', 'DEFAULT'],
          },
        ],
      },
    };
    const options = {
      urlScheme: 'nuxie-claim://',
      associatedDomains: ['links.example.com', 'applinks:go.example.com', 'links.example.com'],
      androidAppLinksHosts: ['Links.Example.com', 'go.example.com'],
    };

    const once = withNuxie(base, options);
    expect(once.scheme).toEqual(['existingapp', 'nuxie-claim']);
    expect((once.ios as { associatedDomains: string[] }).associatedDomains).toEqual([
      'webcredentials:auth.example.com',
      'applinks:links.example.com',
      'applinks:go.example.com',
    ]);
    const filters = (once.android as { intentFilters: Array<Record<string, unknown>> }).intentFilters;
    expect(filters).toHaveLength(2);
    expect(filters[1]).toEqual({
      action: 'VIEW',
      autoVerify: true,
      data: [
        { scheme: 'https', host: 'links.example.com' },
        { scheme: 'https', host: 'go.example.com' },
      ],
      category: ['BROWSABLE', 'DEFAULT'],
    });

    // Idempotent when applied twice with the same options.
    const twice = withNuxie(once, options);
    expect(twice).toEqual(once);
    // Original config was not mutated in place.
    expect(base.scheme).toBe('existingapp');
    expect(base.ios.associatedDomains).toEqual(['webcredentials:auth.example.com']);
    expect(base.android.intentFilters).toHaveLength(1);
  });

  test('sets single string scheme when none is present yet', () => {
    const configured = withNuxie({ name: 'App', slug: 'app' }, { urlScheme: 'myapp' });
    expect(configured.scheme).toBe('myapp');
    expect(withNuxie(configured, { urlScheme: 'myapp' }).scheme).toBe('myapp');
  });

  test('rejects unknown options and invalid option values with clear errors', () => {
    const config = { name: 'App', slug: 'app' };
    expect(() => withNuxie(config, { apiKey: 'pk_live_123' })).toThrow(/Unknown Nuxie config plugin option/);
    expect(() => withNuxie(config, [] as unknown as Record<string, unknown>)).toThrow(/must be an object/);
    expect(() => withNuxie(config, { urlScheme: '123-bad' })).toThrow(/urlScheme/);
    expect(() => withNuxie(config, { associatedDomains: ['https://links.example.com'] })).toThrow(/associatedDomains/);
    expect(() => withNuxie(config, { androidAppLinksHosts: ['https://links.example.com/r'] })).toThrow(/androidAppLinksHosts/);
  });

  test('withNuxiePreview configures custom scheme, Android nuxie-preview filter, and Universal/App Links idempotently', () => {
    expect(withNuxie.withNuxiePreview).toBe(previewPluginEntry);

    const base = {
      name: 'Stillwater',
      slug: 'stillwater',
      ios: { associatedDomains: ['webcredentials:auth.stillwater.app'] },
      android: { intentFilters: [] },
    };

    const options = {
      scheme: 'Stillwater://',
      previewSubdomain: 'Stillwater',
      androidPlatformId: 'plat_android_1',
    };

    const once = previewPluginEntry(base, options);
    expect(once.scheme).toBe('stillwater');
    expect((once.ios as { associatedDomains: string[] }).associatedDomains).toEqual([
      'webcredentials:auth.stillwater.app',
      'applinks:stillwater.nuxie.app',
    ]);
    expect((once.android as { intentFilters: Array<Record<string, unknown>> }).intentFilters).toEqual([
      {
        action: 'VIEW',
        data: [{ scheme: 'stillwater', host: 'nuxie-preview' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
      {
        action: 'VIEW',
        autoVerify: true,
        data: [{ scheme: 'https', host: 'stillwater.nuxie.app', path: '/nuxie-preview/plat_android_1' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ]);

    // Idempotent when applied twice and never mutates original config.
    expect(previewPluginEntry(once, options)).toEqual(once);
    expect(base.ios.associatedDomains).toEqual(['webcredentials:auth.stillwater.app']);
    expect(base.android.intentFilters).toEqual([]);
  });

  test('withNuxiePreview infers existing Expo config.scheme and supports full *.nuxie.app subdomain host', () => {
    const base = { name: 'App', slug: 'app', scheme: 'myapp' };
    const configured = previewPluginEntry(base, { previewSubdomain: 'acme.nuxie.app' });
    expect(configured.scheme).toBe('myapp');
    expect((configured.ios as { associatedDomains: string[] }).associatedDomains).toEqual([
      'applinks:acme.nuxie.app',
    ]);
    expect((configured.android as { intentFilters: Array<Record<string, unknown>> }).intentFilters).toEqual([
      {
        action: 'VIEW',
        data: [{ scheme: 'myapp', host: 'nuxie-preview' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
      {
        action: 'VIEW',
        autoVerify: true,
        data: [{ scheme: 'https', host: 'acme.nuxie.app', pathPrefix: '/nuxie-preview/' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ]);
  });

  test('withNuxiePreview rejects blocked schemes, invalid subdomains, and mismatched options', () => {
    const config = { name: 'App', slug: 'app' };
    expect(() => previewPluginEntry(config, {})).toThrow(/requires a custom URL/);
    expect(() => previewPluginEntry(config, { scheme: 'https' })).toThrow(/reserved scheme/);
    expect(() => previewPluginEntry(config, { scheme: 'nuxie-preview' })).toThrow(/reserved scheme/);
    expect(() => previewPluginEntry(config, { scheme: 'myapp', urlScheme: 'otherapp' })).toThrow(/must match/);
    expect(() => previewPluginEntry(config, { scheme: 'myapp', androidPlatformId: 'plat_1' })).toThrow(/requires "previewSubdomain"/);
    expect(() => previewPluginEntry(config, { scheme: 'myapp', previewSubdomain: 'https://acme.nuxie.app' })).toThrow(/previewSubdomain/);
    expect(() => previewPluginEntry(config, { scheme: 'myapp', apiKey: 'pk_live_1' })).toThrow(/Unknown Nuxie preview config plugin option/);
  });
});
