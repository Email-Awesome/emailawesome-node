/**
 * Smoke-suite guard (D29: no pre-production host, the base URL is required and never
 * defaulted): `checkSmokeEnv` in test/smoke/env-check.ts refuses an unsafe or incomplete
 * environment before any request; the live smoke checks assert real values.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as guard from '../smoke/env-check.js';

type Env = Record<string, string | undefined>;
// The implementation adds `checkSmokeEnv(env)` to env-check.ts; until then this is undefined and the calls fail.
const checkSmokeEnv = (guard as { checkSmokeEnv?: (env: Env) => void }).checkSmokeEnv as (
  env: Env,
) => void;
const setup = guard.default;

const ROOT = new URL('../../', import.meta.url);
const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');

/** The production host, taken from the vendored OpenAPI document's servers. */
function productionHost(): string {
  const m = /^servers:\s*\n-\s*url:\s*(\S+)/m.exec(read('openapi/public-sdk-v1.yaml'));
  expect(m, 'servers url in openapi/public-sdk-v1.yaml').not.toBeNull();
  return new URL(m?.[1] ?? '').hostname;
}

const KEY = 'test-key-not-real';
const env = (baseUrl: string | undefined): Record<string, string | undefined> => ({
  EMAIL_AWESOME_API_KEY: KEY,
  EMAIL_AWESOME_BASE_URL: baseUrl,
});

describe('checkSmokeEnv', () => {
  it('accepts an https non-production base URL', () => {
    expect(() => checkSmokeEnv(env('https://smoke.example.test'))).not.toThrow();
  });

  it('refuses to run without EMAIL_AWESOME_BASE_URL (never a default)', () => {
    expect(() => checkSmokeEnv(env(undefined))).toThrow(/EMAIL_AWESOME_BASE_URL/);
    expect(() => checkSmokeEnv(env('  '))).toThrow(/EMAIL_AWESOME_BASE_URL/);
  });

  it('refuses to run without EMAIL_AWESOME_API_KEY', () => {
    expect(() => checkSmokeEnv({ EMAIL_AWESOME_BASE_URL: 'https://smoke.example.test' })).toThrow(
      /EMAIL_AWESOME_API_KEY/,
    );
  });

  it('refuses a non-https base URL', () => {
    expect(() => checkSmokeEnv(env('http://smoke.example.test'))).toThrow(/https/);
    expect(() => checkSmokeEnv(env('ftp://smoke.example.test'))).toThrow(/https/);
  });

  it.each([
    ['plain', (h: string) => `https://${h}`],
    ['upper case', (h: string) => `https://${h.toUpperCase()}`],
    ['trailing dot', (h: string) => `https://${h}.`],
    ['upper case, trailing dot, path', (h: string) => `https://${h.toUpperCase()}./api`],
    ['with a port', (h: string) => `https://${h}:443`],
    ['several trailing dots', (h: string) => `https://${h}...`],
    ['upper case, several trailing dots, port', (h: string) => `https://${h.toUpperCase()}..:8443`],
  ])('refuses the production host (%s)', (_name, build) => {
    expect(() => checkSmokeEnv(env(build(productionHost())))).toThrow(/production/i);
  });

  it('refuses an unparseable base URL cleanly (no raw parser error)', () => {
    for (const bad of ['https://[::1', 'https://', 'not a url', 'https://exa mple.test']) {
      expect(() => checkSmokeEnv(env(bad)), bad).toThrow(/EMAIL_AWESOME_BASE_URL must be a valid/);
    }
  });

  it('refuses a base URL that carries userinfo', () => {
    expect(() => checkSmokeEnv(env('https://user:pw@smoke.example.test'))).toThrow(/credentials/);
    expect(() => checkSmokeEnv(env('https://user@smoke.example.test'))).toThrow(/credentials/);
    expect(() => checkSmokeEnv(env(`https://user:pw@${productionHost()}`))).toThrow(
      /credentials|production/i,
    );
  });

  describe('never prints the API key in a refusal', () => {
    const refusals: Array<[string, Env]> = [
      ['missing base URL', env(undefined)],
      ['blank base URL', env('   ')],
      ['non-https', env('http://smoke.example.test')],
      ['production host', env(`https://${productionHost()}`)],
      ['production host with trailing dots', env(`https://${productionHost()}..`)],
      ['unparseable URL', env('https://[::1')],
      ['userinfo', env('https://user:pw@smoke.example.test')],
      ['the key itself as userinfo', env(`https://${KEY}:${KEY}@smoke.example.test`)],
      ['the key in a non-https URL', env(`http://smoke.example.test/?k=${KEY}`)],
      ['the key in an unparseable URL', env(`https://[::1/${KEY}`)],
      ['missing key', { EMAIL_AWESOME_BASE_URL: 'https://smoke.example.test' }],
    ];
    it.each(refusals)('%s', (_name, e) => {
      let message: string | undefined;
      try {
        checkSmokeEnv(e);
      } catch (error) {
        message = String(error);
      }
      expect(message, 'expected a refusal').toBeDefined();
      expect(message).not.toContain(KEY);
    });
  });
});

describe('smoke global setup', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('throws without EMAIL_AWESOME_BASE_URL', () => {
    process.env['EMAIL_AWESOME_API_KEY'] = KEY;
    delete process.env['EMAIL_AWESOME_BASE_URL'];
    expect(() => setup()).toThrow(/EMAIL_AWESOME_BASE_URL/);
  });

  it('throws for a non-https base URL', () => {
    process.env['EMAIL_AWESOME_API_KEY'] = KEY;
    process.env['EMAIL_AWESOME_BASE_URL'] = 'http://smoke.example.test';
    expect(() => setup()).toThrow(/https/);
  });
});

describe('live smoke checks', () => {
  const src = read('test/smoke/live.smoke.ts');

  it('asserts ids are non-empty strings', () => {
    expect(src).toMatch(/typeof validation\.id\)\.toBe\('string'\)/);
    expect(src).toMatch(/typeof list\.id\)\.toBe\('string'\)/);
    expect(src).toMatch(/validation\.id\)\.not\.toBe\(''\)/);
    expect(src).toMatch(/list\.id\)\.not\.toBe\(''\)/);
  });

  it('allows a null balance', () => {
    expect(src).not.toMatch(/typeof status\.balance\)\.toBe\('number'\)/);
    expect(src).toMatch(/balance[\s\S]{0,120}null/);
  });

  it('never defaults the base URL or names the production host', () => {
    expect(src).not.toContain(productionHost());
    expect(src).not.toMatch(/BASE_URL'\]\s*(\?\?|\|\|)/);
  });
});
