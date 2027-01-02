import { blobResourceUri, maxUploadBytes, PayloadTooLarge, whenPresent, withoutReply } from "@integragents/contracts"
import type { CredentialIdentity } from "@integragents/contracts"
import { BlobStore, Integrations } from "@integragents/integrations"
import { Effect, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import {
  invokeAsProfile,
  listEffectiveTools,
  reachableBy,
  refreshProfileTools,
  toGatewayError,
  toolListPatience
} from "@integragents/gateway-core"
import { GatewayStoreService } from "@integragents/gateway-core"
import { GatewayApi } from "../api.ts"
import { requireProfileCaller } from "../identity.ts"
import { capture } from "../observability.ts"
import { awaitProfileApproval, invokeDependencies } from "../operations.ts"
import { listProfileResources, profileConnections, readProfileResource } from "../resources.ts"
import { listProfileSkills } from "../skills.ts"
import { listProfileEventTypes, pollProfileEvents } from "../event-types.ts"
import { withAppSession } from "../app-sessions.ts"

export const DelegatedLayer = HttpApiBuilder.group(GatewayApi, "delegated", (handlers) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const integrations = yield* Integrations
    const blobs = yield* BlobStore
    return handlers
      .handle("whoami", () =>
        Effect.map(requireProfileCaller, ({ profile, origin, subject }): CredentialIdentity => ({
          profile: { id: profile.id, name: profile.name },
          credential: {
            kind: origin.caller.oauthGrantId === null ? "key" : "login",
            name: origin.caller.credentialName ?? profile.name
          },
          subject: subject ?? null
        }))
      )
      .handle("listTools", (request) =>
        Effect.gen(function* () {
          const { profile, subject } = yield* requireProfileCaller
          yield* capture(refreshProfileTools(store, integrations, profile.id, { subject, patience: toolListPatience }))
          const tools = yield* capture(
            listEffectiveTools(store, profile.id, {
              schemas: request.query["schemas"],
              integrations,
              subject,
              ...whenPresent("integration", request.query["integration"]),
              ...whenPresent("connection", request.query["connection"]),
              ...whenPresent("tool", request.query["tool"])
            })
          )
          return { tools: tools.filter(reachableBy(subject)) }
        })
      )
      .handle("execute", (request) =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          const { profile, origin, subject } = caller
          const call = {
            alias: request.payload.alias,
            tool: request.payload.tool,
            arguments: request.payload.arguments ?? {}
          }
          const outcome = yield* capture(
            invokeAsProfile(yield* invokeDependencies, {
              profile,
              origin,
              ...call,
              ...whenPresent("subject", subject),
              interaction: { relay: true, ...whenPresent("answer", request.payload.answer) },
              ...whenPresent("idempotencyKey", request.payload.idempotencyKey)
            })
          )
          const shown = yield* withAppSession(caller, call, outcome)
          if (shown.status === "succeeded") return withoutReply(shown)
          return shown.status === "failed" ? withoutReply(shown) : shown
        })
      )
      .handle("listResources", () =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          return { resources: yield* listProfileResources(yield* profileConnections(caller)) }
        })
      )
      .handle("readResource", (request) =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          return {
            contents: yield* readProfileResource(yield* profileConnections(caller), request.query["uri"]).pipe(
              Effect.catchTag("InputAsked", (asked) => Effect.fail(toGatewayError(asked)))
            )
          }
        })
      )
      .handle("listSkills", () =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          return { skills: yield* listProfileSkills(yield* profileConnections(caller)) }
        })
      )
      .handle("listEventTypes", () =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          return { eventTypes: yield* listProfileEventTypes(yield* profileConnections(caller)) }
        })
      )
      .handle("pollEvents", (request) =>
        Effect.gen(function* () {
          const caller = yield* requireProfileCaller
          const { alias, ...poll } = request.payload
          return yield* pollProfileEvents(yield* profileConnections(caller), alias, poll)
        })
      )
      .handle("blob", (request) =>
        Effect.gen(function* () {
          const opened = yield* capture(blobs.open(request.params["id"]))
          return opened.content
        })
      )
      .handle("uploadBlob", ({ query, payload }) =>
        Effect.gen(function* () {
          const stored = yield* capture(
            blobs.write(
              {
                contentType: query["contentType"] ?? "application/octet-stream",
                filename: query["filename"]
              },
              Stream.mapError(payload, () => new PayloadTooLarge({ limitBytes: maxUploadBytes }))
            )
          )
          return { uri: blobResourceUri(stored.id) }
        })
      )
      .handle("approval", (request) =>
        Effect.gen(function* () {
          const id = request.params["id"]
          const { profile } = yield* requireProfileCaller
          return withoutReply(yield* awaitProfileApproval(profile, id, request.query["wait"] ?? 0))
        })
      )
  })
)
