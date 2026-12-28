# bq-analytics

[![ci](https://github.com/javidjamae/bq-analytics/actions/workflows/ci.yml/badge.svg)](https://github.com/javidjamae/bq-analytics/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/javidjamae/bq-analytics?label=release)](https://github.com/javidjamae/bq-analytics/releases/latest)
[![downloads](https://img.shields.io/github/downloads/javidjamae/bq-analytics/total?label=downloads)](https://github.com/javidjamae/bq-analytics/releases)
[![last commit](https://img.shields.io/github/last-commit/javidjamae/bq-analytics)](https://github.com/javidjamae/bq-analytics/commits/main)
[![license](https://img.shields.io/github/license/javidjamae/bq-analytics)](LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![BigQuery](https://img.shields.io/badge/BigQuery-669DF6?logo=googlebigquery&logoColor=white)

Use BigQuery as a product analytics backend: one events table, typed tracking,
and an ingestion endpoint you can mount in any framework.

It is a pipeline that has been running a production SaaS product's analytics
since 2025, pulled out so other projects can use the same table shape and the
same queries. No vendor, no per-event pricing, no sampling — your events, in
your warehouse, queryable in SQL.

## Why not a product analytics SaaS

You already pay for BigQuery, and the free tier (10 GB stored, 1 TB scanned per
month) covers more traffic than most products ever see. What you give up is a
prebuilt UI; what you get back is every event at full fidelity, joinable against
anything else in your warehouse, with no sampling and no retention cliff.

Ad blockers are the other reason. A first-party ingestion endpoint on your own
domain has nothing for a blocklist to match on, and server-side events —
webhooks, cron jobs, background workers — never touch a browser at all.

## Install

Consumers install a prebuilt tarball from a GitHub Release. There is no npm
registry involved.

```jsonc
// package.json
"dependencies": {
  "bq-analytics": "https://github.com/javidjamae/bq-analytics/releases/download/v0.4.0/bq-analytics-0.4.0.tgz"
}
```

The URL pins the version, and the lockfile records a checksum for it, so an
install is reproducible and a swapped asset fails loudly. The release badge
above tracks the current version if this snippet falls behind.

**Consumers on pnpm must pin 10.15.0 or newer.** GitHub redirects the release
URL above to a signed `release-assets.githubusercontent.com` address whose
token is valid for about an hour. pnpm 10.0.0 follows that redirect and writes
the *signed* URL into `pnpm-lock.yaml` as the resolution, so the lockfile
expires with the token and every later install fails:

```
ERR_PNPM_FETCH_618  GET https://release-assets.githubusercontent.com/... : jwt:expired - 618
```

pnpm 10.15.0 records the stable `github.com` URL instead and re-resolves the
redirect at install time. Pin it in the consumer:

```jsonc
// package.json
"packageManager": "pnpm@10.15.0"
```

The failure is delayed, which is what makes it confusing: the lockfile works
until the token expires, then every install starts failing at once, including
CI and production builds that were green an hour earlier. Nothing about the
release or the tarball is wrong when this happens; only the lockfile entry is.

`@google-cloud/bigquery` is an optional peer dependency — install it only in
the app that owns the credentials.

**Do not install this as a git dependency** (`github:javidjamae/bq-analytics`).
It will appear to work and then fail in production. A git dependency is
compiled at install time by a `prepare` script, and the TypeScript that script
needs is a devDependency, so `pnpm install --prod`, `npm ci --omit=dev` and
`--ignore-scripts` all fail with the package half-installed. Docker images are
where this bites, and a laptop never reproduces it because a laptop install is
never production-only.

The release tarball has `dist/` in it already, so nothing is compiled at
install time and none of that applies.

## Architecture

One service owns the GCP service account and writes to BigQuery. Everything
else posts to that service over HTTP with a shared secret. That keeps
credentials in one place and means a browser, a cron job, and a webhook handler
all use the same interface.

```
browser ──┐
cron ─────┼──► HttpSink ──► /api/events (createIngestHandler) ──► BigQuerySink ──► BigQuery
webhook ──┘                                                   ▲
                                                              └── or call BigQuerySink directly
                                                                  from the credential holder
```

## Quickstart

### 1. Provision the tables

```bash
./scripts/provision.sh my-gcp-project --writer analytics-writer@my-gcp-project.iam.gserviceaccount.com
```

Creates `analytics` and `analytics_dev`, each with an `events` table
day-partitioned on `timestamp` and an `identity` view over it (see
[Identity](#identity); the `analytics_dev` one keeps test rows, since local
traffic is all marked test). With `--writer`, grants that service account
`roles/bigquery.dataEditor` (insert events) and `roles/bigquery.jobUser` (run
queries, e.g. a freshness check) on the project. Both are project-wide, so
keep analytics in its own GCP project. Safe to re-run.

### 2. Mount an ingestion endpoint

```ts
// app/api/events/route.ts  (Next.js App Router)
import { createIngestHandler } from 'bq-analytics/server'
import { BigQuerySink } from 'bq-analytics/server'

export const POST = createIngestHandler({
  sink: new BigQuerySink(),
  secret: process.env.ANALYTICS_API_SECRET,
})
```

### 3. Track from the server

```ts
import { createTracker } from 'bq-analytics'
import { BigQuerySink } from 'bq-analytics/server'

const analytics = createTracker({
  sink: new BigQuerySink(),
  source: 'api',
  onError: (error, { events }) => logger.error({ error, events }, 'analytics lost'),
})

await analytics.track('call_booked', { cta_source: '/blog/why-ab-tests-lie' })
```

### 3b. Serving browser traffic on the same endpoint

The browser cannot hold a secret, so a page-facing endpoint needs
`allowPublic`. Public (secretless) events get their `source` forced to
`browser`, so they can never impersonate a trusted server source; requests
that do present the secret keep their declared source. Treat public rows as
directional and keep money-grade events (conversions) coming from
secret-bearing server callers such as webhooks.

```ts
export const POST = createIngestHandler({
  sink: new BigQuerySink(),
  secret: process.env.ANALYTICS_API_SECRET, // trusted server callers
  allowPublic: true,                        // browser beacons, same URL
})
```

A public endpoint cannot trust a `user_id` the page sends either. Give the
handler `resolveUserId` and it asks your own session who is signed in:

```ts
export const POST = createIngestHandler({
  sink: new BigQuerySink(),
  secret: process.env.ANALYTICS_API_SECRET,
  allowPublic: true,
  resolveUserId: async (request) => (await getSession(request))?.userId ?? null,
  resolveUserIdTimeoutMs: 500, // default 1000
})
```

It runs once per public request, after the body is validated. Its answer is
every event's `user_id`, and whatever the body claimed is discarded; `null`
means signed out, and an integer id is stored as its string. A resolver that
throws, runs past its time limit or returns anything else writes the events
signed out and reports through `onError`, so a slow session store never
costs you the event. Secret-bearing requests skip it and keep their own
`user_id`. Without the option, nothing changes.

### 4. Track from the browser

```ts
import { createBrowserTracker } from 'bq-analytics/browser'

const analytics = createBrowserTracker({ url: '/api/events' })
analytics.page()
analytics.track('cta_clicked', { location: 'nav' })
```

The browser tracker manages `anonymous_id` (localStorage, stable across visits)
and `session_id` (30 minutes of inactivity by default), captures page context
including a same-origin `referrer_path`, and delivers with `sendBeacon` so
events survive the page being closed.

## Failures are reported, never swallowed

Tracking must not break the request it rides along with — a broken analytics
pipeline should never take down a checkout. But swallowing the error outright is
the worse bug, because a total outage then looks exactly like a quiet week, and
the one tool you would use to notice is the tool that is down.

So `createTracker` never throws into your code, and always reports:

```ts
createTracker({
  sink,
  onError: (error, { sink, events }) => logger.error({ error, sink, events }),
  // For backfills and tests, where losing events silently defeats the point:
  throwOnError: true,
})

tracker.stats() // { sent, failed, lastError, lastErrorAt } — assert on it in tests
```

The ingest handler is equally blunt: a failed write returns 502 rather than a
202 that lies to the caller.

## Test traffic

`is_test` defaults to `true` unless `NODE_ENV === 'production'`, and
`BigQuerySink` writes to `analytics_dev` unless `BQ_DATASET` says otherwise.
Polluting real analytics from a laptop is therefore an explicit choice, not an
accident — which matters, because the damage is silent and permanent. Every
query in `sql/` filters `WHERE NOT is_test`.

### Internal traffic

`is_test` covers localhost and previews, but your own team browsing the
LIVE site still records like real visitors. Open any page once with
`?internal=1` and the tracker marks that browser in localStorage: every
later event carries `internal: true` in its properties, on every page,
until `?internal=0` clears it. Filter it out with
`AND JSON_VALUE(properties, '$.internal') IS NULL`, or pass
`internal: true|false` to `createBrowserTracker` to force the state.

## Environment

| Variable | Used by | Default |
| --- | --- | --- |
| `GOOGLE_CLOUD_PROJECT` | `BigQuerySink` | Application Default Credentials |
| `BQ_DATASET` | `BigQuerySink` | `analytics` in production, else `analytics_dev` |
| `BQ_TABLE` | `BigQuerySink` | `events` |
| `ANALYTICS_API_SECRET` | ingest handler, `HttpSink` | none — **required in production** |

## Querying

`sql/` holds the recipes that make this feel like a product analytics tool
rather than an event log:

- `funnel.sql` — ordered step-by-step conversion, counting a step only when it
  follows the previous one for the same person
- `attribution.sql` — which page or post produced a conversion, as a rate
  against that page's own traffic
- `active-users.sql` — DAU, WAU, MAU and the stickiness ratio
- `identity.sql` — the identity view: which visitor became which user (see
  [Identity](#identity))

```bash
bq query --use_legacy_sql=false \
  --parameter='steps:ARRAY<STRING>:["page_viewed","cta_clicked","call_booked"]' \
  --parameter='days:INT64:30' < sql/funnel.sql
```

## Identity

Browser events carry the visitor's `anonymous_id`; server events (a payment
webhook, a background job) know the user. Three pieces join them:

1. **`resolveUserId`** on the ingest handler stamps the signed-in user on
   browser events from your session (see [3b](#3b-serving-browser-traffic-on-the-same-endpoint)).
2. **`readAnonymousId(request)`** from `bq-analytics/server` returns the
   visitor's id on a server request, or `null`. The browser tracker mirrors
   its id into a first-party `ba_anonymous_id` cookie for this. Put it on
   server-side events so they join the page views before them.
   Turn the cookie off with `createBrowserTracker({ anonymousIdCookie: false })`.
   [Visitor Handoff](docs/carrying-the-visitor.md) covers the
   flows that lose it: a redirect to another origin and back, a hosted
   checkout, and a link opened on another device.
3. **The identity view**, one row per (`anonymous_id`, `user_id`) with
   `first_linked_at`, built from rows that carry both. `provision.sh` creates
   it; `identityViewDDL({ project, dataset, table, view })` from the root
   entry renders it for any other names.

The view's rules:

- A browser seen with more than one user (a shared computer) is **left out**.
  A wrong attribution is worse than a missing one.
- One user can have several browsers, so the mapping is one-to-many: count
  people with `COUNT(DISTINCT user_id)`. Each `anonymous_id` appears at most
  once, so joining events to it never duplicates an event.
- It shows the browser was later used by that account, not that the anonymous
  activity came first. Compare timestamps when order matters.
- Test rows are left out (`includeTest: true` keeps them).
- It trusts each row's `user_id`. On a public endpoint, set `resolveUserId`:
  without it, a page can write any `user_id` it likes, and so link or unlink
  any browser it knows the id of.
- It reads `anonymous_id`, `user_id`, `timestamp` and `is_test` across the
  table's whole history, so a query joined through it pays for that scan too.
  On a large table, materialise it on a schedule and join to the copy.

To count a visitor's signed-out events under the account they became:

```sql
SELECT COALESCE(e.user_id, i.user_id, e.anonymous_id) AS actor, e.event_name
FROM `analytics.events` e
LEFT JOIN `analytics.identity` i ON i.anonymous_id = e.anonymous_id
WHERE NOT e.is_test
```

The funnel, attribution and active-users queries each carry a note showing the
same change.

## Event ids and tenants

Two optional fields for server code that writes through `BigQuerySink`:

```ts
const outbox = createTracker({
  sink: new BigQuerySink(),
  source: 'outbox',
  throwOnError: true, // or a failed write looks delivered, and is never retried
})

await outbox.track('order_placed', { plan: 'pro' }, {
  event_id: outboxRow.id,           // your id, the same on every attempt
  timestamp: outboxRow.created_at,  // ISO 8601; otherwise each attempt gets its own
  tenant_id: 'tenant-a',            // whose row this is, in a shared table
})
// only now mark the outbox row delivered
```

- **`event_id`** is the row's dedupe key. Give your own when an event can be
  delivered twice, such as from an outbox that retries. Without one, each row
  gets a random UUID.
- **`tenant_id`** marks whose row it is, in a table that keeps many tenants'
  events. Without one, the row has no `tenant_id` key at all.

Each is a string of 1 to 128 characters, not blank, stored exactly as given.
`null` and `undefined` mean "none given". Anything else makes the sink reject
the whole batch before it is sent, so the tracker reports it through `onError`
(or throws, with `throwOnError`). An invalid id is never swapped for a
generated one, because that would lose your dedupe key without a sign.

Nothing removes a duplicate for you: a row delivered twice is stored twice,
under one id. Keep the first when you query:

```sql
SELECT * FROM `analytics.events`
WHERE NOT is_test
QUALIFY ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY created_at) = 1
```

That query needs ids that are unique across the whole table. If two tenants
can produce the same id (each with its own sequence, say), use
`PARTITION BY tenant_id, event_id`, or one tenant's event hides the other's.

The recipes in `sql/` do not do this, and they do not filter by tenant.

**Only server code that calls the sink can set them.** `createIngestHandler`
removes both from every event it receives, with or without the secret. A
browser could otherwise overwrite the dedupe key or write rows as another
tenant, and a shared secret does not say which tenant its holder may write for.
A request that carries them is still accepted, and its rows land with a
generated id and no tenant. `HttpSink` refuses to send an event that has
either, so a server that uses it finds out instead of losing them.

### Existing tables

A table created before `tenant_id` existed keeps working as long as you send
no tenant. `event_id` needs no change. `provision.sh` leaves an existing table
alone, so add the column yourself, on each dataset you use, before you send
one:

```sql
ALTER TABLE `analytics.events` ADD COLUMN IF NOT EXISTS tenant_id STRING;
```

BigQuery refuses a row that names a column the table lacks, and every other row
in that insert with it. The client throws a `PartialFailureError` whose
`message` can be empty; the reasons are in its `errors`: `no such field:
tenant_id.` on the row that carried the tenant, `stopped` on the rest. A table
that is already taking inserts can go on answering this for a few minutes after
the `ALTER` (30 seconds to 2 minutes in our runs), so wait until a test row is
accepted.

## Event naming

The schema is generic on purpose, so the discipline has to live in convention.
Across projects, keep to:

- **snake_case, past tense**: `signed_up`, `call_booked`, `job_completed`
- **the event names the thing that happened, not the UI that caused it** —
  `call_booked`, not `checkout_iframe_success`
- **`properties` for what varies, `context` for ambient facts.** Plan, amount,
  and source path are properties; page, referrer, device, and locale are context
- **never put PII in `properties`.** Hash identifiers before they go in

Two projects that disagree on names can never answer a question that spans both,
and no library can enforce that for you.

## Versioning

The git tag is the version. Releases keep four things in agreement:
`package.json`, `src/version.ts` (exported as `VERSION`, and asserted against
`package.json` by the test suite), the CHANGELOG entry, and the annotated tag.

```bash
npm run release -- patch   # or minor, major, or an explicit 1.2.3
git push && git push --tags
```

Pushing the tag is what publishes it. That triggers
`.github/workflows/release.yml`, which tests, builds, packs and attaches
`bq-analytics-<version>.tgz` to a GitHub Release. Until that workflow is green
there is nothing for a consumer to install, so a half-finished release cannot
be picked up by accident.

Pre-1.0, minor versions may change the public API; the CHANGELOG says so when
they do. Upgrade a consumer by bumping the version in the release URL in its
`package.json`, which keeps the upgrade visible in that repo's diff and
revertible on its own.

## Development

```bash
npm install
npm test        # compiles, then runs node:test against dist/

npm run build   # the e2e harness serves dist/browser.js, so build first
npx playwright install chromium
npm run test:e2e
```

The e2e suite drives `src/browser.ts` in a real Chromium through a small
harness in `e2e/harness/` that records whatever the tracker delivers. It exists
for the behaviour that stubbed globals cannot reach: delivery during page
unload, the fetch fallback when a beacon is refused, storage that throws, and
sessionStorage expiring with the tab. Asserting only that an event *arrived*
is not enough for the unload cases — on localhost an ordinary fetch also
completes before teardown — so the harness records which transport was used
and the specs assert on that.
