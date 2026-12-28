# Changelog

Consumers install a prebuilt tarball attached to a GitHub Release, so **the git
tag is the version**. Every entry below corresponds to a `vX.Y.Z` tag you can
pin.

This project follows [semantic versioning](https://semver.org). Before 1.0.0,
minor versions may still change the public API; the entries say so when they do.

## Unreleased

_Nothing yet._

## 0.5.0 — 2026-12-28

### Added

- **Caller-supplied `event_id`.** Optional on `AnalyticsEvent`. `BigQuerySink`
  stores it exactly as given, so a consumer with an outbox can recognise a row
  that was delivered twice. Without one, each row gets a random UUID as before.
- **`tenant_id`.** Optional on `AnalyticsEvent`, and a new NULLABLE STRING
  column in the schema, for a table that keeps many tenants' events. A row
  without one has no `tenant_id` key, so existing tables keep taking rows
  unchanged. To send one to an existing table, add the column first:
  ``ALTER TABLE `analytics.events` ADD COLUMN IF NOT EXISTS tenant_id STRING``.

Both must be strings of 1 to 128 characters, not blank. An invalid one makes
`BigQuerySink` reject the batch, and `buildRow` throw, instead of writing a
different id. `createIngestHandler` removes both from every request, with or
without the secret, so only server code that calls the sink can set them, and
`HttpSink` rejects a send that carries either.
Nothing changes for a consumer that sends neither.

**Before upgrading**, check whether your events already carry a top-level
`event_id` or `tenant_id`. 0.4.0 ignored both, and TypeScript does not flag an
extra key on an event built elsewhere and passed in. They now take effect: a
`tenant_id` sent to a table without the column fails the whole insert, and
`HttpSink` refuses either. Add the column first, or drop the keys. See
[Event ids and tenants](README.md#event-ids-and-tenants).

## 0.4.0 — 2026-11-18

### Added

- **`resolveUserId` on `createIngestHandler`.** Optional. For public
  (secretless) requests it decides the signed-in user from your own session,
  after the body is validated; its answer replaces any `user_id` the body
  carried, and `null` writes the events signed out. It has a time limit
  (`resolveUserIdTimeoutMs`, default 1000); a resolver that times out, throws
  or returns something other than a string, an integer or null writes the
  events signed out and reports through `onError` (with an empty events
  list), never dropping them. An integer id is stored as its string.
  Secret-authenticated requests are unchanged, and without the option the
  handler behaves exactly as before.
- **`readAnonymousId(request)` in `bq-analytics/server`.** Returns the browser
  tracker's `anonymous_id` from a request's cookies, validated, or `null`, so
  server-side events can carry the visitor. To make that possible the browser
  tracker now also writes its id to a first-party cookie, `ba_anonymous_id`
  (`Path=/`, `SameSite=Lax`, one year, `Secure` on https); the new
  `anonymousIdCookie: false` option turns that off. New docs page,
  [Visitor Handoff](docs/carrying-the-visitor.md), covers
  redirects, hosted checkouts and links opened on another device.
- **The identity view.** `sql/identity.sql`, and `identityViewDDL()` from the
  root entry to render it for any project, dataset, table and view name: one
  row per (`anonymous_id`, `user_id`) with `first_linked_at`. A browser linked
  to more than one user is left out, one user may have several browsers, and
  test rows are left out unless `includeTest` is set. `provision.sh` now
  creates it as `identity` next to each events table (the `analytics_dev` one
  keeps test rows, since local traffic is all marked test); existing projects can
  re-run it (it is idempotent). `funnel.sql`, `attribution.sql` and
  `active-users.sql` carry a note on joining through it.
- **Internal-traffic flag in the browser tracker.** Visit any page once with
  `?internal=1` and that browser is marked in localStorage (`ba_internal`);
  every subsequent event's properties carry `internal: true`, so your own
  team's browsing on the live site is filterable with
  `JSON_VALUE(properties, '$.internal') IS NULL`. `?internal=0` clears the
  mark. Checked per event, so the param works on client-side navigations.
  A new `internal` option on `createBrowserTracker` overrides both, and a
  caller-supplied `internal` property always wins over the stamp.
- **`provision.sh --writer <sa-email>`.** Also grants the app's writer
  service account `roles/bigquery.dataEditor` (insert) and
  `roles/bigquery.jobUser` (query) on the project. Without jobUser the account
  can write events but cannot query them, so a freshness check running as it
  fails. Existing projects: re-run `provision.sh` with `--writer`; it is
  idempotent.

## 0.3.1 — 2026-08-11

_Nothing yet._

## 0.3.0 — 2026-08-11

### Changed

- **Releases now ship a prebuilt tarball, and git installs are no longer
  supported.** Pushing a `vX.Y.Z` tag triggers a workflow that tests, builds and
  attaches `bq-analytics-<version>.tgz` to a GitHub Release; consumers install
  that URL instead of `github:javidjamae/bq-analytics#vX.Y.Z`.

  The `prepare` script is gone with it. Compiling at install time cannot work
  for a production install: the TypeScript the build needs is a devDependency,
  so `pnpm install --prod`, `npm ci --omit=dev` and `--ignore-scripts` all
  failed with the package half-installed and no `dist/`. It surfaced as
  `ERR_PNPM_PREPARE_PACKAGE` in a Docker build, and never on a laptop, because
  a laptop install is never production-only.

  Migrating: replace the `github:` spec with the release URL from the entry
  below. Nothing about the API changes.

## 0.2.0 — 2026-08-08

### Added
- `createIngestHandler` accepts `allowPublic` (+ `publicSource`, default
  `browser`): accept secretless browser traffic on the same endpoint that
  serves secret-bearing server callers. Public events get their `source`
  forced, so an unauthenticated request can never impersonate a trusted
  server source; a wrong secret is still rejected rather than downgraded to
  public. Browser analytics cannot hold a secret, so without this the
  handler's production guard made `createBrowserTracker` unusable against it.

## 0.1.0 — 2026-08-08

First cut. Extracted from a production SaaS product's BigQuery analytics
pipeline, running since 2025, generalised so any project can use the same
table and tools.

### Added
- `createTracker()` — typed `track` / `trackEvent` / `trackEvents`, with a
  `source` and `is_test` default per tracker and delivery counters via `stats()`.
- `BigQuerySink` — streaming inserts, with `@google-cloud/bigquery` as a lazily
  imported optional peer dependency so browser and HTTP-only consumers never
  bundle it.
- `HttpSink` — posts to an ingestion endpoint with a shared secret and a
  request timeout, so only one service needs GCP credentials.
- `createIngestHandler()` — a web-standard `Request`/`Response` endpoint that
  drops into Next.js route handlers, Hono, Bun, or Deno. Constant-time secret
  comparison, batch size cap, and it refuses to build without a secret in
  production.
- `createBrowserTracker()` — anonymous and session id management, page context
  capture, and `sendBeacon` delivery that survives page unload.
- The canonical `events` schema, as TypeScript, as a BigQuery schema JSON, and
  as generated DDL. Matches the originating table column for column, so an
  existing dataset can adopt this library with no migration.
- `scripts/provision.sh` — creates `analytics` and `analytics_dev` with the
  events table, day-partitioned on `timestamp`. Safe to re-run.
- SQL recipes for funnels, per-page conversion attribution, and active users
  with stickiness.

### Notes on defaults
- Delivery failures are reported through `onError` (defaulting to
  `console.error`), never swallowed. `throwOnError` opts into raising them for
  backfills and tests.
- `is_test` defaults to true outside `NODE_ENV=production`, so writing to real
  analytics from a laptop is an explicit choice rather than an accident.
- The ingest handler awaits the write by default; pass `waitUntil` only on a
  platform that keeps the function alive after the response.
