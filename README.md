# Email Awesome Node.js SDK

`@emailawesome/sdk` is the official Node.js and TypeScript client for the Email Awesome API: validate email
addresses one by one or in bulk, upload and download validated lists, and check your account balance.

**Async validation with a callback is the recommended mode and the most accurate one.** You submit an address,
Email Awesome validates it thoroughly, and sends the result to a URL you control when it is ready. The SDK does
not poll or wait for you.

## Quick start

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome(); // reads EMAIL_AWESOME_API_KEY

const validation = await client.validations.create({
  email: 'jane.doe@example.com',
  callback: { url: 'https://your-app.example.com/hooks/email-validation' },
});
console.log(validation.id, validation.status);
```

Your callback URL receives the result; see [Handling the callback](#handling-the-callback).

## Install

Requires Node.js 22 or later. The package ships ESM and CommonJS builds with bundled type declarations.

```sh
npm install @emailawesome/sdk
```

## Configure

The client reads the API key from the `EMAIL_AWESOME_API_KEY` environment variable. Every option can also be
passed explicitly.

```ts
import { EmailAwesome } from '@emailawesome/sdk';

// Relies on EMAIL_AWESOME_API_KEY; construction throws if it is missing.
const apiKey = process.env.EMAIL_AWESOME_API_KEY;
if (!apiKey) throw new Error('EMAIL_AWESOME_API_KEY is not set');

const client = new EmailAwesome({
  apiKey, // default: the same variable
  baseUrl: 'https://api.emailawesome.com', // default
  timeoutMs: 30_000, // default 30 s per attempt (realtime has its own limits)
  maxRetries: 3, // default 3; applies to safe operations only
});
```

The API key is never logged and is redacted from every error.

## Async validation with a callback (recommended)

`validations.create` is the recommended way to validate an address and gives the most accurate result. It
returns as soon as the request is accepted; the final result is delivered to your callback.

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome();

const validation = await client.validations.create({
  email: 'jane.doe@example.com',
  callback: {
    url: 'https://your-app.example.com/hooks/email-validation',
    method: 'POST', // default
    headers: { 'x-webhook-secret': process.env.WEBHOOK_SECRET ?? '' }, // sent back with the callback
  },
  forceCacheRefresh: false, // optional: skip cached results
});

console.log(validation.id, validation.status);

// Fetch the current state of a validation at any time (no waiting or polling helper is provided):
const current = await client.validations.get(validation.id);
console.log(current.status);
```

Callback header values are treated as secrets and redacted from errors.

## Async bulk

`validations.createBulk` submits several addresses with one callback. A single request accepts 1 to 200 emails.
The SDK does not split larger inputs into chunks: send them in batches of your own, or upload a list instead
(see [Lists](#lists-upload-status-download)).

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome();

const result = await client.validations.createBulk({
  emails: ['jane.doe@example.com', 'john.roe@example.com'],
  callback: { url: 'https://your-app.example.com/hooks/email-validation' },
});

console.log('accepted count', result.acceptedValidations.length);
console.log('declined count', result.rejectedValidations.length);
```

Print counts and ids only: accepted entries carry the address and rejected entries are wire objects, so keep
both out of your logs.

## Handling the callback

Pass the raw request body your endpoint received to `parseCallback`. It accepts a string, a `Buffer` or
`Uint8Array`, or an already parsed object, and returns a typed `Validation`. `isFinal` tells you whether a
status will no longer change.

```ts
import express from 'express';
import { isFinal, parseCallback, CallbackParseError } from '@emailawesome/sdk';

const app = express();

app.post('/hooks/email-validation', express.raw({ type: '*/*' }), (req, res) => {
  try {
    const validation = parseCallback(req.body as Buffer);
    console.log(validation.id, validation.status);
    if (isFinal(validation.status)) {
      if (!validation.emailAddressStatus) {
        // final without a verdict (for example FAILED): handle as "not validated"
      } else {
        // store the result: emailAddressStatus is VALID, INVALID, UNKNOWN or CATCH_ALL
      }
    }
    res.sendStatus(204);
  } catch (e) {
    if (e instanceof CallbackParseError) {
      res.sendStatus(400);
      return;
    }
    throw e;
  }
});
```

`PENDING` is not a verdict: only a final status that carries an `emailAddressStatus` is a result, and a final
status without one means the address was not validated.

Status values are open: a value added by a newer API version is passed through as a string, so keep a default
branch in your own `switch`. Verify the header you set in `callback.headers` before trusting a request.

## Lists: upload, status, download

Upload a CSV of emails, check progress, then download the results. Uploads are streamed, never loaded whole into
memory. `file` can be a path, a Node `Readable`, a web `ReadableStream` or a `Blob`.

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome();

// Upload (never retried; see Errors and retries)
const list = await client.lists.upload({ file: './emails.csv' });

// Status and metrics
const details = await client.lists.get(list.id);
console.log(details.status, details.progress);

// A download link for the results, optionally filtered by status
const link = await client.lists.exportLink(list.id, { statuses: ['VALID', 'CATCH_ALL'] });
// The link is a credential-like URL: hand it to the person downloading, never log it.

// Stream the results straight to a file (or to a WritableStream)
await client.lists.download(list.id, './results.csv', { statuses: ['VALID'] });
```

`download` does not wait for the list to finish: call it once `lists.get` reports completion. The download
request never carries your API key and never follows redirects. If streaming fails part-way, a file the call
created is removed.

## Realtime validation

Faster, but may be less conclusive than async validation. Use async validation when accuracy matters.

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome();

const result = await client.realtime.validate('jane.doe@example.com');
console.log(result.status);

// More checks, longer timeout
const extended = await client.realtime.validate('jane.doe@example.com', { extended: true });
console.log(extended.status);
```

The client timeout is 15 s, or 40 s with `extended: true`, whatever `timeoutMs` says. Realtime calls are never
retried because each call may be billed.

## Account status

```ts
import { EmailAwesome } from '@emailawesome/sdk';

const client = new EmailAwesome();

const account = await client.account.status();
console.log(account.balance, account.subscription?.nextRenewalDate);
```

## Errors and retries

All errors extend `EmailAwesomeError`. HTTP failures are `ApiError` (with `httpStatus`, `codes`, `messages`,
`requestId`) and its subclasses `BadRequestError`, `AuthenticationError`, `NotFoundError`,
`DuplicateListUploadError` (a repeat upload of the same content; `earlierList` may identify the first one),
`RateLimitedError` (`retryAfter`) and `ServerError`. Transport problems are `ConnectionError` and
`TimeoutError`; bad setup is `ConfigurationError`; a malformed callback body is `CallbackParseError`.

```ts
import {
  EmailAwesome,
  ConnectionError,
  DuplicateListUploadError,
  ServerError,
  TimeoutError,
} from '@emailawesome/sdk';

const client = new EmailAwesome();

try {
  await client.lists.upload({ file: './emails.csv' });
} catch (e) {
  if (e instanceof DuplicateListUploadError) {
    console.log('already uploaded', e.earlierList?.id);
  } else if (
    (e instanceof ServerError || e instanceof TimeoutError || e instanceof ConnectionError) &&
    e.outcomeUnknown
  ) {
    // The request may have been processed: look for the list before uploading again.
  } else {
    throw e;
  }
}
```

- Safe operations (`account.status`, `validations.get`, `lists.get`, `lists.exportLink`, the download) are retried up to
  `maxRetries` times (default 3) on connection errors, 429, 502, 503 and 504, with exponential backoff, jitter and
  `Retry-After` honoured.
- `validations.create`, `validations.createBulk`, `lists.upload` and realtime calls are never retried. When they
  fail with a timeout, a network error or a 5xx, `outcomeUnknown` is `true`.
- Redirects are never followed, so your credentials cannot reach another host. A 3xx normally raises `ApiError`
  with its `httpStatus`. Node-only exception: a 3xx in reply to a list upload raises `ConnectionError` with
  `outcomeUnknown` set to `true`, because the streaming transport that keeps uploads memory-flat cannot expose
  the status. Treat it like any unknown outcome and check for the list before uploading again.
- API keys, the values of your callback headers and email addresses are redacted from error messages and bodies.

## Versioning

The SDK follows semantic versioning. Releases and changes are listed in [CHANGELOG.md](CHANGELOG.md). The current
version is available as `VERSION`.

## Maintainers, support and local development

- Owners: see [OWNERS](OWNERS) and [CODEOWNERS](CODEOWNERS). Work is tracked in Jira project EMA.
- Support: support@emailawesome.com. Security reports: see [SECURITY.md](SECURITY.md).

```sh
npm ci
npm test                 # unit tests; contract tests are skipped
PRISM=1 npm test         # also runs the contract tests against a Prism mock of the OpenAPI document
npm run typecheck && npm run lint

# Live smoke (needs a non-production key and base URL; not part of npm test)
export EMAIL_AWESOME_API_KEY=...   # exported rather than typed inline
export EMAIL_AWESOME_BASE_URL=...  # https URL of the target host; there is no default
npm run smoke
```

A smoke run leaves its synthetic validations and small uploaded lists in the smoke account; there is no cleanup
step, so use a dedicated non-production account.
