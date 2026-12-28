import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createTracker } from '../tracker.js'
import { BigQuerySink, buildRow } from '../sinks/bigquery.js'
import { HttpSink } from '../sinks/http.js'
import { eventsDDL, EVENTS_SCHEMA } from '../schema.js'
import { VERSION } from '../version.js'
import type { AnalyticsEvent, AnalyticsRow, Sink } from '../types.js'

function recordingSink(): Sink & { events: AnalyticsEvent[] } {
  const events: AnalyticsEvent[] = []
  return {
    name: 'recording',
    events,
    async send(batch) {
      events.push(...batch)
    },
  }
}

function failingSink(message = 'boom'): Sink {
  return {
    name: 'failing',
    async send() {
      throw new Error(message)
    },
  }
}

test('stamps source and marks non-production traffic as test', async () => {
  const sink = recordingSink()
  const tracker = createTracker({ sink, source: 'web', isTest: true })

  await tracker.track('call_booked', { cta_source: '/blog/why-ab-tests-lie' })

  assert.equal(sink.events.length, 1)
  assert.equal(sink.events[0]?.event_name, 'call_booked')
  assert.equal(sink.events[0]?.source, 'web')
  assert.equal(sink.events[0]?.is_test, true)
  assert.deepEqual(sink.events[0]?.properties, { cta_source: '/blog/why-ab-tests-lie' })
})

test('event-supplied context wins over the tracker default', async () => {
  const sink = recordingSink()
  const tracker = createTracker({
    sink,
    context: () => ({ app: 'example-app', release: 'abc123' }),
  })

  await tracker.trackEvent({ event_name: 'page_viewed', context: { release: 'override' } })

  assert.deepEqual(sink.events[0]?.context, { app: 'example-app', release: 'override' })
})

test('a failing sink never throws into the caller, but is always reported', async () => {
  const reported: string[] = []
  const tracker = createTracker({
    sink: failingSink('bigquery unavailable'),
    onError: (error, ctx) => reported.push(`${ctx.sink}: ${error.message}`),
  })

  await tracker.track('signed_up')

  assert.deepEqual(reported, ['failing: bigquery unavailable'])
  assert.equal(tracker.stats().failed, 1)
  assert.equal(tracker.stats().sent, 0)
  assert.equal(tracker.stats().lastError?.message, 'bigquery unavailable')
})

test('a reporter that throws still cannot break the caller', async () => {
  const tracker = createTracker({
    sink: failingSink(),
    onError: () => {
      throw new Error('logger is down too')
    },
  })

  await assert.doesNotReject(() => tracker.track('signed_up'))
  assert.equal(tracker.stats().failed, 1)
})

test('throwOnError surfaces failures for backfills and tests', async () => {
  const tracker = createTracker({ sink: failingSink('insert rejected'), throwOnError: true })

  await assert.rejects(() => tracker.track('signed_up'), /insert rejected/)
})

test('an empty batch is a no-op, not a round trip', async () => {
  let calls = 0
  const tracker = createTracker({
    sink: {
      name: 'counting',
      async send() {
        calls++
      },
    },
  })

  await tracker.trackEvents([])

  assert.equal(calls, 0)
  assert.equal(tracker.stats().sent, 0)
})

test('buildRow serializes JSON columns and fills the required fields', () => {
  const row = buildRow({
    event_name: 'call_booked',
    properties: { cta_source: '/blog/post' },
    source: 'web',
    is_test: false,
  })

  assert.match(row.event_id, /^[0-9a-f-]{36}$/)
  assert.equal(row.properties, '{"cta_source":"/blog/post"}')
  assert.equal(row.context, null)
  assert.equal(row.user_id, null)
  assert.equal(row.is_test, false)
  assert.ok(Date.parse(row.timestamp) > 0)
  assert.ok(Date.parse(row.created_at) > 0)
})

test('buildRow defaults is_test to false so server events are never mislabelled', () => {
  assert.equal(buildRow({ event_name: 'x' }).is_test, false)
})

test('buildRow keeps a valid event_id and tenant_id exactly as given', () => {
  for (const id of ['a', ' order:42 ', '0', 'é'.repeat(128), 'x'.repeat(128)]) {
    const row = buildRow({ event_name: 'x', event_id: id, tenant_id: id })
    assert.equal(row.event_id, id)
    assert.equal(row.tenant_id, id)
  }
})

test('buildRow makes a fresh UUID when event_id is absent or null', () => {
  const ids = [{}, { event_id: undefined }, { event_id: null }].map(
    (fields) => buildRow({ event_name: 'x', ...fields }).event_id
  )
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  assert.equal(new Set(ids).size, ids.length)
})

test('buildRow throws on an invalid event_id or tenant_id, without echoing it', () => {
  const tooLong = 'x'.repeat(129)
  for (const field of ['event_id', 'tenant_id']) {
    for (const [value, problem] of [
      ['', /got a blank one/],
      [' \n', /got a blank one/],
      [tooLong, /got 129 characters$/],
      [42, /got type number/],
      [{}, /got type object/],
      [false, /got type boolean/],
    ] as const) {
      const event = { event_name: 'x', [field]: value } as unknown as AnalyticsEvent
      assert.throws(() => buildRow(event), (error: Error) => {
        assert.match(error.message, new RegExp(`^${field} must be a string of 1 to 128 characters`))
        assert.match(error.message, problem)
        assert.ok(!error.message.includes(tooLong))
        return true
      })
    }
  }
})

test('a row without a tenant has exactly the v0.4.0 keys, so an older table still takes it', () => {
  const before = [
    'event_id',
    'event_name',
    'user_id',
    'anonymous_id',
    'session_id',
    'timestamp',
    'properties',
    'context',
    'source',
    'created_at',
    'is_test',
  ]
  for (const fields of [{}, { tenant_id: undefined }, { tenant_id: null }, { event_id: 'e-1' }]) {
    assert.deepEqual(Object.keys(buildRow({ event_name: 'x', ...fields })), before)
  }
  assert.deepEqual(Object.keys(buildRow({ event_name: 'x', tenant_id: 't-1' })), [...before, 'tenant_id'])
})

function recordingClient() {
  const inserts: AnalyticsRow[][] = []
  const client = {
    dataset: () => ({ table: () => ({ insert: async (rows: AnalyticsRow[]) => inserts.push(rows) }) }),
  }
  return { client, inserts }
}

test('a tracker carries event_id and tenant_id through BigQuerySink to the row', async () => {
  const { client, inserts } = recordingClient()
  const tracker = createTracker({ sink: new BigQuerySink({ client }), throwOnError: true })

  await tracker.track('order_placed', { plan: 'pro' }, { event_id: 'outbox-1', tenant_id: 't-1' })

  assert.equal(inserts[0]?.[0]?.event_id, 'outbox-1')
  assert.equal(inserts[0]?.[0]?.tenant_id, 't-1')
})

test('an invalid event_id fails the whole batch, reported with the events and nothing written', async () => {
  const { client, inserts } = recordingClient()
  const reported: string[] = []
  const tracker = createTracker({
    sink: new BigQuerySink({ client }),
    onError: (error, { events }) => reported.push(`${events.length}: ${error.message}`),
  })

  await tracker.trackEvents([{ event_name: 'a', event_id: 'ok' }, { event_name: 'b', event_id: '' }])

  assert.equal(inserts.length, 0)
  assert.deepEqual(reported, [
    '2: event_id must be a string of 1 to 128 characters, got a blank one',
  ])
})

test('HttpSink raises a non-2xx response rather than reporting success', async () => {
  const sink = new HttpSink({
    url: 'https://example.test/api/events',
    secret: 's3cret',
    fetchImpl: (async () =>
      new Response('nope', { status: 500, statusText: 'Server Error' })) as typeof fetch,
  })

  await assert.rejects(() => sink.send([{ event_name: 'x' }]), /500/)
})

test('HttpSink refuses an event_id or tenant_id, which the endpoint would drop, before posting', async () => {
  let posts = 0
  const sink = new HttpSink({
    url: 'https://example.test/api/events',
    fetchImpl: (async () => {
      posts++
      return new Response('{}', { status: 202 })
    }) as typeof fetch,
  })

  for (const field of ['event_id', 'tenant_id']) {
    await assert.rejects(
      () => sink.send([{ event_name: 'a' }, { event_name: 'b', [field]: 'v' }]),
      new RegExp(`cannot deliver ${field}`)
    )
  }
  assert.equal(posts, 0)

  await sink.send([{ event_name: 'a', event_id: null, tenant_id: undefined }])
  assert.equal(posts, 1)
})

test('HttpSink sends the shared secret and the event envelope', async () => {
  let seenHeader: string | null = null
  let seenBody: unknown = null
  const sink = new HttpSink({
    url: 'https://example.test/api/events',
    secret: 's3cret',
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seenHeader = (init.headers as Record<string, string>)['x-analytics-secret'] ?? null
      seenBody = JSON.parse(init.body as string)
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch,
  })

  await sink.send([{ event_name: 'call_booked' }])

  assert.equal(seenHeader, 's3cret')
  assert.deepEqual(seenBody, { events: [{ event_name: 'call_booked' }] })
})

test('the DDL covers every column in the schema and partitions by day', () => {
  const ddl = eventsDDL('analytics')
  for (const field of EVENTS_SCHEMA) {
    assert.ok(ddl.includes(field.name), `DDL is missing ${field.name}`)
  }
  assert.ok(ddl.includes('PARTITION BY DATE(timestamp)'))
  assert.ok(ddl.includes('is_test BOOL NOT NULL'))
})

test('schema/events.schema.json and EVENTS_SCHEMA are the same columns', () => {
  const url = new URL('../../schema/events.schema.json', import.meta.url)
  assert.deepEqual(JSON.parse(readFileSync(url, 'utf8')), EVENTS_SCHEMA)
})

test('tenant_id is a NULLABLE STRING, last, so an existing table can add it', () => {
  const { name, type, mode } = EVENTS_SCHEMA.at(-1)!
  assert.deepEqual({ name, type, mode }, { name: 'tenant_id', type: 'STRING', mode: 'NULLABLE' })
})

test('the exported VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(
    VERSION,
    pkg.version,
    'src/version.ts drifted from package.json — run `npm run release` rather than editing either by hand'
  )
})
