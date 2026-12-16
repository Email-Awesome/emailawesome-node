import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Env = Record<string, string | undefined>;

/** The production host: the first `servers` entry of the vendored OpenAPI document. */
function productionHost(): string {
  const yaml = readFileSync(
    fileURLToPath(new URL('../../openapi/public-sdk-v1.yaml', import.meta.url)),
    'utf8',
  );
  const match = /^servers:\s*\n-\s*url:\s*(\S+)/m.exec(yaml);
  if (match?.[1] === undefined) throw new Error('Smoke guard cannot read the production host.');
  return normalise(new URL(match[1]).hostname);
}

const normalise = (host: string): string => host.toLowerCase().replace(/\.+$/, '');

/**
 * Refuses an incomplete or unsafe smoke environment. The base URL is required (never defaulted), must be https
 * and must not be the production host. Messages never include the API key.
 */
export function checkSmokeEnv(env: Env): void {
  const missing = ['EMAIL_AWESOME_API_KEY', 'EMAIL_AWESOME_BASE_URL'].filter(
    (name) => (env[name] ?? '').trim() === '',
  );
  if (missing.length > 0) {
    throw new Error(
      `Smoke suite needs ${missing.join(' and ')} set (the smoke environment). Nothing was run.`,
    );
  }
  let url: URL;
  try {
    url = new URL((env['EMAIL_AWESOME_BASE_URL'] ?? '').trim());
  } catch {
    throw new Error('EMAIL_AWESOME_BASE_URL must be a valid https URL. Nothing was run.');
  }
  if (url.protocol !== 'https:') {
    throw new Error('EMAIL_AWESOME_BASE_URL must be an https URL. Nothing was run.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(
      'EMAIL_AWESOME_BASE_URL must not carry credentials (user information). Nothing was run.',
    );
  }
  if (normalise(url.hostname) === productionHost()) {
    throw new Error(
      'EMAIL_AWESOME_BASE_URL points at the production host; the smoke suite refuses to run there.',
    );
  }
}

/** Fails fast, before any test runs, when the smoke environment is incomplete or unsafe. */
export default function setup(): void {
  checkSmokeEnv(process.env);
}
