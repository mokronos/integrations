import * as Cloudflare from "@alchemy.run/cloudflare"
import { SqliteClient } from "@effect/sql-sqlite-do"
import { decodeBase64UrlField } from "@integragents/contracts"
import { createGatewayService } from "@integragents/gateway-api"
import { BlobStore, platformConnect } from "@integragents/integrations"
import { createEncryption, deliverDueApprovalNotifications, runMaintenance } from "@integragents/gateway-core"
import { Effect, Layer, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

/** Blobs share the object's SQLite storage; `r2Blobs` from ./r2-blobs.ts replaces this once R2 is enabled. */
const blobs = Effect.succeed(BlobStore.sqlLayer)

const GatewayEnvironment = Schema.Struct({
  INTEGRATIONS_MASTER_KEY: Schema.String,
  INTEGRATIONS_PUBLIC_URL: Schema.String,
  CF_VERSION_METADATA: Schema.Struct({ id: Schema.String })
})

/**
 * The whole gateway, as one object: its SQLite database is the gateway's
 * database, and requests reach it one at a time, the way they reach the
 * process a local install runs.
 */
export class Gateway extends Cloudflare.DurableObject<Gateway>()(
  "Gateway",
  Effect.gen(function* () {
    const blobStore = yield* blobs
    const environment = yield* Cloudflare.WorkerEnvironment
    return Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState
      const env = yield* Schema.decodeUnknownEffect(GatewayEnvironment)(environment).pipe(Effect.orDie)
      const masterKey = decodeBase64UrlField("INTEGRATIONS_MASTER_KEY", env.INTEGRATIONS_MASTER_KEY)
      const service = yield* Effect.promise(() =>
        createGatewayService({
          connect: () => platformConnect,
          sqlClient: SqliteClient.layer({ storage: state.raw.storage }),
          blobs: blobStore,
          encryption: createEncryption(masterKey),
          maintenance: false,
          secureCookies: true,
          build: env.CF_VERSION_METADATA.id
        })
      )
      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const remoteAddress = request.headers["cf-connecting-ip"]
          const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
          const response = yield* Effect.promise(() =>
            service.handle(web, remoteAddress === undefined ? {} : { remoteAddress })
          )
          yield* state.waitUntil(Effect.promise(() => service.flushTelemetry()))
          return HttpServerResponse.fromWeb(response)
        }),
        /** A whole sweep reads whole tables, and Cloudflare counts every row: only an hour's first tick makes one. */
        maintain: (scheduledTime: number) =>
          Effect.gen(function* () {
            const at = new Date(scheduledTime)
            if (at.getUTCMinutes() < 5) yield* runMaintenance(service.store, service.blobs, at)
            else yield* service.store.expireApprovals(at).pipe(Effect.withTracerEnabled(false))
            yield* deliverDueApprovalNotifications({
              store: service.store,
              dashboardUrl: env.INTEGRATIONS_PUBLIC_URL
            })
          }).pipe(
            Effect.withSpan("Maintenance.scheduled"),
            Effect.provide(Layer.merge(service.egress, service.telemetry)),
            Effect.ensuring(Effect.promise(() => service.flushTelemetry())),
            Effect.orDie
          )
      }
    })
  })
) {}
