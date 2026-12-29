import { Effect, Schema } from "effect"
import { EventCursor, EventOccurrence, JsonObjectSchema, WebhookSecret } from "@integragents/contracts"
import {
  ApiKeyId,
  ConnectionName,
  ConnectionOwner,
  IntegrationSlug,
  OAuthGrantId,
  ProfileId,
  SubjectId
} from "../domain.ts"
import type { SqlValue, StoreQueries, GatewayStoreError } from "./sql.ts"
import { operation } from "./sql.ts"

/** Who subscribed: a profile's key, or an OAuth app acting for a person. */
export type EventWebhookPrincipal =
  | { readonly kind: "key"; readonly id: ApiKeyId }
  | { readonly kind: "oauth"; readonly id: OAuthGrantId }

const Secrets = Schema.Struct({
  current: WebhookSecret,
  /** Signed with as well until then, so a client that rotated can verify what was on its way. */
  previous: Schema.optional(Schema.Struct({ secret: WebhookSecret, until: Schema.Number }))
})

const Pending = Schema.Struct({
  /** The position before the first of these. */
  after: EventCursor,
  events: Schema.Array(EventOccurrence)
})

const EventWebhookRow = Schema.Struct({
  id: Schema.String,
  profileId: ProfileId,
  subjectId: Schema.NullOr(SubjectId),
  event: Schema.String,
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  connection: ConnectionName,
  upstreamEvent: Schema.String,
  via: Schema.Literals(["poll", "webhook"]),
  arguments: Schema.String,
  url: Schema.String,
  secrets: Schema.String,
  cursor: EventCursor,
  pending: Schema.String,
  attempts: Schema.Number,
  leasedUntil: Schema.Number,
  expiresAt: Schema.Number
}).pipe(
  Schema.encodeKeys({
    profileId: "profile_id",
    subjectId: "subject_id",
    connection: "connection_name",
    upstreamEvent: "upstream_event",
    leasedUntil: "leased_until",
    expiresAt: "expires_at"
  })
)

export interface EventWebhook extends Omit<typeof EventWebhookRow.Type, "arguments" | "secrets" | "pending"> {
  readonly arguments: typeof JsonObjectSchema.Type
  readonly secrets: typeof Secrets.Type
  readonly pending: typeof Pending.Type
}

export type EventWebhookProgress = Pick<EventWebhook, "cursor" | "pending" | "attempts">

/** Webhooks clients subscribed to events, and what each is still owed. */
export interface EventWebhookStore {
  findEventWebhook(id: string): Effect.Effect<EventWebhook | undefined, GatewayStoreError>
  /** Creates it, or gives one that lapsed a new life. */
  putEventWebhook(
    webhook: Omit<EventWebhook, "attempts" | "leasedUntil">,
    principal: EventWebhookPrincipal,
    at: number
  ): Effect.Effect<void, GatewayStoreError>
  /** Extends its life and has whatever is still owed tried again now. */
  refreshEventWebhook(
    id: string,
    refresh: Pick<EventWebhook, "secrets" | "expiresAt">,
    at: number
  ): Effect.Effect<void, GatewayStoreError>
  deleteEventWebhook(id: string): Effect.Effect<void, GatewayStoreError>
  deleteExpiredEventWebhooks(at: number): Effect.Effect<number, GatewayStoreError>
  /** The URLs the principal's live subscriptions deliver to, one for each subscription. */
  listEventWebhookUrls(
    principal: EventWebhookPrincipal,
    at: number
  ): Effect.Effect<ReadonlyArray<string>, GatewayStoreError>
  /** Whether the profile and the credential that subscribed are still good. */
  eventWebhookStands(id: string): Effect.Effect<boolean, GatewayStoreError>
  listDueEventWebhooks(at: number): Effect.Effect<ReadonlyArray<string>, GatewayStoreError>
  /** Has the subscriptions to one event of one connection looked at now, but for those backing off; their ids. */
  hastenEventWebhooks(
    source: Pick<EventWebhook, "owner" | "integration" | "connection" | "upstreamEvent">,
    at: number
  ): Effect.Effect<ReadonlyArray<string>, GatewayStoreError>
  /** Takes the lease on one that is due; nothing when it is not, or somebody else holds it. */
  claimEventWebhook(id: string, at: number, until: number): Effect.Effect<EventWebhook | undefined, GatewayStoreError>
  /** Records progress and extends the lease; the webhook as it now is, or nothing once the lease or webhook is lost. */
  saveEventWebhook(
    held: EventWebhook,
    progress: EventWebhookProgress,
    until: number
  ): Effect.Effect<EventWebhook | undefined, GatewayStoreError>
  /** Ends the lease, due again then; or sooner when it was hastened meanwhile and is not backing off. */
  releaseEventWebhook(held: EventWebhook, dueAt: number): Effect.Effect<void, GatewayStoreError>
}

const IdRow = Schema.Struct({ id: Schema.String })
const UrlRow = Schema.Struct({ url: Schema.String })

const principalColumn = (principal: EventWebhookPrincipal) =>
  principal.kind === "key" ? "api_key_id" : "oauth_grant_id"

export const eventWebhookStore = (db: StoreQueries): EventWebhookStore => {
  const sealed = <A, I>(schema: Schema.Codec<A, I>, value: A) =>
    db.seal(JSON.stringify(Schema.encodeSync(schema)(value)))

  const one = (query: string, args: ReadonlyArray<SqlValue>) =>
    Effect.gen(function* () {
      const row = yield* db.one(EventWebhookRow, query, args)
      if (row === undefined) return undefined
      return {
        ...row,
        arguments: yield* db.openJson(JsonObjectSchema, row.arguments),
        secrets: yield* db.openJson(Secrets, row.secrets),
        pending: yield* db.openJson(Pending, row.pending)
      } satisfies EventWebhook
    })

  return {
    findEventWebhook: (id) =>
      operation("findEventWebhook", one("SELECT * FROM gateway_event_webhook WHERE id = ?", [id])),

    putEventWebhook: (webhook, principal, at) =>
      operation(
        "putEventWebhook",
        db.run(
          `INSERT INTO gateway_event_webhook
             (id, profile_id, ${principalColumn(principal)}, subject_id, event, owner, integration, connection_name,
              upstream_event, via, arguments, url, secrets, cursor, pending, attempts, due_at, leased_until,
              created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             via = excluded.via, secrets = excluded.secrets, cursor = excluded.cursor, pending = excluded.pending,
             attempts = 0, due_at = excluded.due_at, leased_until = 0, expires_at = excluded.expires_at`,
          [
            webhook.id,
            webhook.profileId,
            principal.id,
            webhook.subjectId,
            webhook.event,
            webhook.owner,
            webhook.integration,
            webhook.connection,
            webhook.upstreamEvent,
            webhook.via,
            sealed(JsonObjectSchema, webhook.arguments),
            webhook.url,
            sealed(Secrets, webhook.secrets),
            webhook.cursor,
            sealed(Pending, webhook.pending),
            at,
            at,
            webhook.expiresAt
          ]
        )
      ),

    refreshEventWebhook: (id, { secrets, expiresAt }, at) =>
      operation(
        "refreshEventWebhook",
        db.run("UPDATE gateway_event_webhook SET secrets = ?, expires_at = ?, attempts = 0, due_at = ? WHERE id = ?", [
          sealed(Secrets, secrets),
          expiresAt,
          at,
          id
        ])
      ),

    deleteEventWebhook: (id) =>
      operation("deleteEventWebhook", db.run("DELETE FROM gateway_event_webhook WHERE id = ?", [id])),

    deleteExpiredEventWebhooks: (at) =>
      operation(
        "deleteExpiredEventWebhooks",
        db.changed("DELETE FROM gateway_event_webhook WHERE expires_at <= ? RETURNING id", [at])
      ),

    listEventWebhookUrls: (principal, at) =>
      operation(
        "listEventWebhookUrls",
        Effect.map(
          db.all(
            UrlRow,
            `SELECT url FROM gateway_event_webhook WHERE ${principalColumn(principal)} = ? AND expires_at > ?`,
            [principal.id, at]
          ),
          (rows) => rows.map(({ url }) => url)
        )
      ),

    eventWebhookStands: (id) =>
      operation(
        "eventWebhookStands",
        Effect.map(
          db.count(
            `SELECT count(*) AS total
             FROM gateway_event_webhook w
             JOIN gateway_profile p ON p.id = w.profile_id AND p.revoked_at IS NULL
             LEFT JOIN gateway_api_key k ON k.id = w.api_key_id AND k.revoked_at IS NULL
             LEFT JOIN gateway_oauth_grant g ON g.id = w.oauth_grant_id AND g.revoked_at IS NULL
             WHERE w.id = ? AND (k.id IS NOT NULL OR g.id IS NOT NULL)`,
            [id]
          ),
          (total) => total > 0
        )
      ),

    listDueEventWebhooks: (at) =>
      operation(
        "listDueEventWebhooks",
        Effect.map(
          db.all(
            IdRow,
            "SELECT id FROM gateway_event_webhook WHERE leased_until <= ? AND (due_at IS NULL OR due_at <= ?)",
            [at, at]
          ),
          (rows) => rows.map(({ id }) => id)
        )
      ),

    hastenEventWebhooks: (source, at) =>
      operation(
        "hastenEventWebhooks",
        Effect.map(
          db.all(
            IdRow,
            `UPDATE gateway_event_webhook SET due_at = ?
             WHERE owner = ? AND integration = ? AND connection_name = ? AND upstream_event = ? AND attempts = 0
             RETURNING id`,
            [at, source.owner, source.integration, source.connection, source.upstreamEvent]
          ),
          (rows) => rows.map(({ id }) => id)
        )
      ),

    claimEventWebhook: (id, at, until) =>
      operation(
        "claimEventWebhook",
        one(
          `UPDATE gateway_event_webhook SET leased_until = ?, due_at = NULL
           WHERE id = ? AND leased_until <= ? AND (due_at IS NULL OR due_at <= ?)
           RETURNING *`,
          [until, id, at, at]
        )
      ),

    saveEventWebhook: (held, { cursor, pending, attempts }, until) =>
      operation(
        "saveEventWebhook",
        one(
          `UPDATE gateway_event_webhook SET cursor = ?, pending = ?, attempts = ?, leased_until = ?
           WHERE id = ? AND leased_until = ? RETURNING *`,
          [cursor, sealed(Pending, pending), attempts, until, held.id, held.leasedUntil]
        )
      ),

    releaseEventWebhook: (held, dueAt) =>
      operation(
        "releaseEventWebhook",
        db.run(
          `UPDATE gateway_event_webhook
           SET leased_until = 0, due_at = CASE WHEN attempts = 0 AND due_at < ? THEN due_at ELSE ? END
           WHERE id = ? AND leased_until = ?`,
          [dueAt, dueAt, held.id, held.leasedUntil]
        )
      )
  }
}
