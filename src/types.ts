/**
 * The canonical event. Mirrors the BigQuery table column for column, so a row
 * in `analytics.events` and an AnalyticsEvent are the same thing.
 */
export interface AnalyticsEvent {
  /**
   * The row's dedupe key, when you need to know it before the row is written:
   * a consumer with an outbox gives the same id on every delivery attempt, so
   * a row delivered twice is recognisable. A string of 1 to 128 characters,
   * not blank, stored exactly as given. Leave it out (or null) for a random
   * UUID. Anything else makes BigQuerySink reject the send, and nothing in
   * that batch is written.
   *
   * Honoured by BigQuerySink only. createIngestHandler removes it from every
   * request body, with or without the secret, so HttpSink refuses to send one.
   */
  event_id?: string | null
  /**
   * Whose row this is, in a table that keeps many tenants' events. Same rules
   * as `event_id`: 1 to 128 characters, honoured by BigQuerySink only, removed
   * by createIngestHandler, refused by HttpSink. Without one the row has no
   * `tenant_id` key at all, so a table that lacks the column keeps taking rows.
   */
  tenant_id?: string | null
  /** Snake_case, past tense, product-agnostic: `signed_up`, `call_booked`. */
  event_name: string
  /** Your auth system's user id, once known. */
  user_id?: string | null
  /** Stable per-browser id, for stitching pre-auth activity to a user later. */
  anonymous_id?: string | null
  /** Resets on a new visit; the unit most funnel questions are asked in. */
  session_id?: string | null
  /** ISO 8601. Defaults to now, at track time rather than receipt time. */
  timestamp?: string
  /** Event-specific fields: `{ plan: 'pro', cta_source: '/blog/post' }`. */
  properties?: Record<string, unknown> | null
  /** Ambient facts: page, referrer, device, locale. */
  context?: Record<string, unknown> | null
  /** What emitted it: `web`, `api`, `cron`. Defaults to the tracker's source. */
  source?: string
  /** Test traffic. Every canonical query filters with `WHERE NOT is_test`. */
  is_test?: boolean
}

/** A row exactly as it is inserted into BigQuery. */
export interface AnalyticsRow {
  event_id: string
  event_name: string
  user_id: string | null
  anonymous_id: string | null
  session_id: string | null
  timestamp: string
  properties: string | null
  context: string | null
  source: string
  created_at: string
  is_test: boolean
  /** Present only when the event carried one. */
  tenant_id?: string
}

/** Somewhere events go. Implement this to add a destination. */
export interface Sink {
  /** Stable name, used in error reports. */
  readonly name: string
  send(events: AnalyticsEvent[]): Promise<void>
}

/**
 * Called whenever delivery fails. Analytics must never break the calling
 * request, but a failure must never be invisible either — see `onError` in
 * TrackerOptions for why there is no silent default.
 */
export type ErrorReporter = (
  error: Error,
  context: { sink: string; events: AnalyticsEvent[] }
) => void

/** Counters for asserting delivery in tests and health checks. */
export interface DeliveryStats {
  sent: number
  failed: number
  lastError?: Error
  lastErrorAt?: string
}
