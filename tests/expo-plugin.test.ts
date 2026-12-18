import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const withNuxie = require('../app.plugin.cjs') as (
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
});
