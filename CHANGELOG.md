# Changelog

All notable changes to this project are documented here.

## [Unreleased]

- Nesting depth: a 2xx body or callback body nested deeper than 100 levels (objects and arrays together, top level is level 1) is malformed: the base `ApiError`, or `CallbackParseError` from `parseCallback`. Freezing is now iterative, so a very deep body never raises a `RangeError`.
- `parseCallback` turns a throwing getter or Proxy in a caller-built object into the usual `CallbackParseError` (fixed message, no cause).
- A link-host error body that fails mid-read after 64 KiB, or has empty chunks past it, keeps the status-mapped error (for example `AuthenticationError` for 403) instead of a `ConnectionError`.
- `Retry-After` dates: "now +/- 50 years" clamps 29 Feb to 28 Feb, like Java `plusYears`.

- Docs and smoke guards: the README no longer prints addresses, wire objects or download links, the callback example handles a final status without a verdict and states that `PENDING` is not a verdict, and `account.status` is listed among the retried operations.
- The smoke suite requires an https `EMAIL_AWESOME_BASE_URL` (never defaulted), refuses the production host, and asserts real values (ids are non-empty strings, a balance may be null).

- Redaction parity: overlapping secret matches are merged into one `[REDACTED]` (no leaked tails, independent of secret order).
- An error body nested deeper than 1,000 levels is treated as plain text and still redacted; it never throws.
- A link-host error body cut at 64 KiB drops its final partial token, so a cut secret or email prefix never leaks.
- Download-link query values are redacted as written and in both percent decodings (`+` kept and `+` as a space).

- Result models: the account subscription type is now `AccountSubscription`.
- List metric counts (`emailMetrics`, `validationEmailMetrics`) may be `undefined` when the API omits them; they are never defaulted to 0.
- Every `raw` is deep-frozen, including `parseCallback` results (a caller-supplied object is copied first, so yours stays mutable), and `ListExport.raw` is now an enumerable property, so it appears in JSON output.
- Results print through custom `util.inspect` and `toString` hooks that show only redaction-safe fields.
- Stricter malformed-field errors: a present field of the wrong type in lists, validations, account and realtime responses raises the base `ApiError` (`CallbackParseError` from `parseCallback`) instead of being passed through or silently dropped.

## [0.1.0]

First release.

- Async validation with a callback (single and bulk, recommended), `validations.get`, `parseCallback` and `isFinal`.
- Lists: upload, get, export link and streamed download.
- Realtime validation and account status.
- Typed errors, safe-operation retries with backoff, timeouts, and redaction of API keys and email addresses.
- README, TSDoc and a smoke suite (`npm run smoke`).
