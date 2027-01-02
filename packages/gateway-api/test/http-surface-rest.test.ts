import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import {
  asJson,
  blobIdOf,
  delegationTemplateOf,
  maxUploadBytes,
  OAuthScopeRequired,
  ToolCallFailed,
  UploadedFile,
  whenPresent
} from "@integragents/contracts"
import { BlobStore, EventsRefused } from "@integragents/integrations"
import { testServices } from "./fixtures.ts"
import { ConnectionName, defaultTenantId, generateApiKey, IntegrationSlug, ProfileId, ToolName } from "./gateway.ts"
import type { ConnectionRef } from "./gateway.ts"
import { JsonBody, JsonRows, connection, keyFor, setup, profileWithKey, sendEmailOn, stubTool } from "./http-support.ts"

describe("gateway http surface", () => {
  it.effect("tells a wrong method on a known path from an unknown path, whatever the method", () =>
    Effect.gen(function* () {
      const { call } = yield* setup()

      for (const method of ["PUT", "PATCH"]) {
        expect([method, (yield* call(method, "/v1/profiles")).status]).toEqual([method, 405])
        expect([method, (yield* call(method, "/v1/nope")).status]).toEqual([method, 404])
      }
    }).pipe(Effect.provide(testServices))
  )

  it.effect("creates a profile from selected tools, refusing tools the catalog does not offer", () =>
    Effect.gen(function* () {
      const { call, store, profile } = yield* setup({
        tools: [
          { address: "tools.gmail.org.work.sendEmail", name: "sendEmail", owner: "org" },
          { address: "tools.gmail.org.work.getEmail", name: "getEmail", owner: "org", defaultDecision: "allow" }
        ]
      })
      const selected = {
        connection: { owner: "org", integration: "gmail", name: "work" },
        tool: "sendEmail",
        decision: "require_approval"
      }
      const response = yield* call("POST", "/v1/profiles", {
        local: true,
        body: { name: "New assistant", tools: [selected] }
      })
      expect(response.status).toBe(201)
      expect(response.body["capabilities"]).toEqual([])
      const id = String(response.body["id"])
      expect(id).not.toBe(profile.id)
      const tools = yield* call("GET", `/v1/profiles/${id}/tools`, { local: true })
      expect(tools.body["tools"]).toMatchObject([
        { alias: "shared__gmail__work", tool: "sendEmail", decision: "require_approval" }
      ])
      expect(yield* store.listProfileTools(profile.id)).toHaveLength(1)
      expect(
        (yield* call("POST", "/v1/profiles", { local: true, body: { name: "New assistant", tools: [selected] } })).body
      ).toMatchObject({ _tag: "AlreadyExists", resource: "profile" })
      expect(
        (yield* call("POST", "/v1/profiles", {
          local: true,
          body: { name: "Unavailable", tools: [{ ...selected, tool: "missing" }] }
        })).body
      ).toMatchObject({ _tag: "NotFound", resource: "tool" })
      expect(yield* store.findProfileByName(defaultTenantId, "Unavailable")).toBeUndefined()
    }).pipe(Effect.provide(testServices))
  )

  it.effect("rejects an unknown or revoked key with 401 and a key of a revoked profile with 403, on every route", () =>
    Effect.gen(function* () {
      const { call, profile, store } = yield* setup({ capabilities: ["administer_gateway"] })
      const refusals = Effect.fnUntraced(function* (secret?: string) {
        const answers = yield* Effect.forEach(["/v1/tools", "/v1/profiles"], (route) =>
          call("GET", route, whenPresent("secret", secret))
        )
        return answers.map(({ status, body }) => [status, body["code"]])
      })
      expect((yield* call("GET", "/v1/profiles")).status).toBe(200)
      expect(yield* refusals("igk_nope")).toEqual(Array(2).fill([401, "unknown-key"]))

      const rotated = yield* generateApiKey
      yield* store.addApiKey({ id: rotated.id, profileId: profile.id, name: "rotated out", hash: rotated.hash })
      yield* store.revokeApiKey(defaultTenantId, rotated.id)
      expect(yield* refusals(rotated.secret)).toEqual(Array(2).fill([401, "key-revoked"]))

      yield* store.revokeProfile(defaultTenantId, profile.id)
      expect(yield* refusals()).toEqual(Array(2).fill([403, "profile-revoked"]))
    }).pipe(Effect.provide(testServices))
  )

  it.effect("lists only the caller's effective tools", () =>
    Effect.gen(function* () {
      const { call, store, profile } = yield* setup({
        tools: [{ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail", defaultDecision: "allow" }]
      })
      yield* store.addProfileTools(profile.id, [
        { connection, tool: ToolName.make("droppedByGmail"), decision: "allow" }
      ])
      const response = yield* call("GET", "/v1/tools")
      expect(response.status).toBe(200)
      expect(response.body["tools"]).toMatchObject([
        {
          alias: "user__sebastian__gmail__work",
          tool: "sendEmail",
          connection: { owner: "user", subject: "sebastian", integration: "gmail", name: "work" },
          decision: "allow",
          delegated: false
        }
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect(
    "saving a profile keeps the decision on a tool its service stopped offering, and turns off one left out",
    () =>
      Effect.gen(function* () {
        const { call, store, profile } = yield* setup({
          catalog: ["sendEmail", "readEmail"].map((name) =>
            stubTool({ address: `tools.gmail.user:sebastian.work.${name}`, name })
          )
        })
        const tool = (name: string) => ({ connection, tool: ToolName.make(name), decision: "allow" as const })
        yield* store.addProfileTools(profile.id, [tool("readEmail"), tool("dropped")])

        const saved = yield* call("POST", `/v1/profiles/${profile.id}/tools`, {
          body: asJson({ tools: [tool("readEmail")] }),
          local: true
        })
        expect(saved.body["tools"]).toMatchObject([{ tool: "readEmail" }])

        yield* store.addProfileTools(profile.id, [tool("sendEmail")])
        const held = (yield* store.listProfileTools(profile.id)).map((row) => String(row.tool))
        expect(held).toEqual(["dropped", "readEmail"])
      }).pipe(Effect.provide(testServices))
  )

  it.effect("a delegated tool starts a flow bound to the subject when they have not connected", () =>
    Effect.gen(function* () {
      const started: Array<{ readonly subject?: string; readonly connection: string }> = []
      const { call, calls, profile } = yield* setup({
        template: true,
        oauthIntegrations: ["gmail"],
        connections: [{ integration: "gmail", name: "work", owner: "user:ada" }],
        tools: [{ address: "tools.gmail.user:ada.work.sendEmail", name: "sendEmail", owner: "user:ada" }],
        oauthStart: (input) =>
          Effect.sync(() => {
            started.push({ ...whenPresent("subject", input.subject), connection: input.connection })
            return {
              id: "session-1",
              integration: input.integration,
              connection: input.connection,
              ...whenPresent("subject", input.subject),
              request: input,
              state: { status: "pending", authorizationUrl: "https://accounts.example/authorize?state=x" }
            }
          })
      })

      expect((yield* call("GET", "/v1/tools")).body["tools"]).toEqual([])
      const anonymous = yield* call("POST", "/v1/execute", {
        body: { alias: "gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      expect(anonymous.status).toBe(403)

      const secret = yield* keyFor(call, profile.id, "sebastian")
      const tools = yield* call("GET", "/v1/tools", { secret })
      expect(tools.body["tools"]).toEqual([
        {
          alias: "gmail__work",
          tool: "sendEmail",
          connection: { owner: "user", integration: "gmail", name: "work" },
          decision: "allow",
          delegated: true,
          readOnly: false,
          destructive: true,
          idempotent: false,
          openWorld: true,
          description: "Send an email"
        }
      ])

      const first = yield* call("POST", "/v1/execute", {
        secret,
        body: { alias: "gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      expect(first.status).toBe(200)
      expect(first.body["status"]).toBe("authorization-required")
      expect(first.body["subject"]).toBe("sebastian")
      expect(started).toEqual([{ subject: "sebastian", connection: "work" }])
      expect(calls).toHaveLength(0)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("asks for the scopes a refused call needs on top of those the connection holds", () =>
    Effect.gen(function* () {
      const started: Array<{ readonly scopes?: ReadonlyArray<string>; readonly subject?: string }> = []
      const { call } = yield* setup({
        oauthIntegrations: ["gmail"],
        connections: [{ integration: "gmail", name: "work", scope: "mail.read" }],
        tools: [{ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail" }],
        failWith: new OAuthScopeRequired({ integration: "gmail", connection: "work", scopes: ["mail.send"] }),
        oauthStart: (input) =>
          Effect.sync(() => {
            started.push({
              ...whenPresent("scopes", input.authMethod.oauth?.scopes),
              ...whenPresent("subject", input.subject)
            })
            return {
              id: "session-1",
              integration: input.integration,
              connection: input.connection,
              request: input,
              state: { status: "pending", authorizationUrl: "https://accounts.example/authorize?state=x" }
            }
          })
      })

      const response = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })

      expect(response.body).toMatchObject({
        status: "authorization-required",
        subject: "sebastian",
        scopes: ["mail.read", "mail.send"],
        session: { state: { status: "pending" } }
      })
      expect(started).toEqual([{ scopes: ["mail.read", "mail.send"], subject: "sebastian" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("hands a caller without a host a dashboard link to the MCP App its result renders in", () =>
    Effect.gen(function* () {
      const { call, calls } = yield* setup({
        dashboardUrl: "https://gateway.example",
        tools: [{ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail" }],
        described: { meta: { ui: { resourceUri: "ui://mail/view.html" } } },
        resources: {
          listed: [],
          contents: {
            "ui://mail/view.html": [
              { uri: "ui://mail/view.html", mimeType: "text/html;profile=mcp-app", text: "<p>mail</p>" }
            ]
          }
        }
      })

      const executed = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      const app = Schema.decodeUnknownSync(JsonBody)(executed.body["app"])
      const session = String(app["session"])
      expect(app).toMatchObject({
        url: `https://gateway.example/apps/${session}`,
        resourceUri: "ui://user__sebastian__gmail__work/mail/view.html"
      })

      expect((yield* call("GET", `/v1/app-sessions/${session}`)).status).toBe(403)
      const opened = yield* call("GET", `/v1/app-sessions/${session}`, { local: true })
      expect(opened.body).toMatchObject({ tool: "sendEmail", result: { structuredContent: { ok: true } } })

      const view = yield* call("POST", `/v1/app-sessions/${session}/read`, {
        local: true,
        body: { uri: String(app["resourceUri"]) }
      })
      expect(view.body).toMatchObject({ contents: [{ text: "<p>mail</p>", mimeType: "text/html;profile=mcp-app" }] })

      const fromView = yield* call("POST", `/v1/app-sessions/${session}/call`, {
        local: true,
        body: { name: "sendEmail", arguments: { to: "b@c.d" } }
      })
      expect(fromView.body).toMatchObject({ structuredContent: { ok: true } })
      expect(calls).toHaveLength(2)

      yield* call("PUT", `/v1/app-sessions/${session}/context`, {
        local: true,
        body: { structuredContent: { selected: "b@c.d" } }
      })
      yield* call("POST", `/v1/app-sessions/${session}/messages`, {
        local: true,
        body: { content: [{ type: "text", text: "Send it to b@c.d too" }] }
      })
      const notes = yield* call("GET", `/v1/app-sessions/${session}/notes`)
      expect(notes.body).toMatchObject({
        context: { structuredContent: { selected: "b@c.d" } },
        messages: [{ role: "user", content: [{ type: "text", text: "Send it to b@c.d too" }] }]
      })
    }).pipe(Effect.provide(testServices))
  )

  it.effect(
    "reads only the profile's tools of the name a call names, and renders the called connection's own app",
    () =>
      Effect.gen(function* () {
        const { call, calls, store, profileToolReads } = yield* setup({
          connections: [{ integration: "gmail", name: "work" }],
          described: { meta: { ui: { resourceUri: "ui://mail/view.html" } } }
        })
        const mail = (name: string): ConnectionRef => ({
          owner: "org",
          integration: IntegrationSlug.make("gmail"),
          name: ConnectionName.make(name)
        })
        const { profile } = yield* profileWithKey(store, "assistant", [
          sendEmailOn(mail("archive"), "allow"),
          sendEmailOn(delegationTemplateOf(connection), "allow"),
          sendEmailOn(mail("work"), "allow"),
          { connection: mail("work"), tool: ToolName.make("deleteEmail"), decision: "require_approval" },
          ...Array.from({ length: 20 }, (_, index) => ({
            connection: mail("work"),
            tool: ToolName.make(`other${index}`),
            decision: "allow" as const
          }))
        ])
        const secret = yield* keyFor(call, profile.id, "sebastian")
        const execute = (alias: string, tool: string) =>
          call("POST", "/v1/execute", { secret, body: { alias, tool, arguments: { to: "a@b.c" } } })
        const readBy = <A, E, R>(request: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            profileToolReads.length = 0
            const answer = yield* request
            return { answer, read: [...new Set(profileToolReads)] }
          })

        for (const alias of ["shared__gmail__work", "shared__gmail__archive"]) {
          const executed = yield* readBy(execute(alias, "sendEmail"))
          expect(executed.answer.body).toMatchObject({ app: { resourceUri: `ui://${alias}/mail/view.html` } })
          expect(executed.read).toEqual(["sendEmail"])

          const { session } = Schema.decodeUnknownSync(JsonBody)(executed.answer.body["app"])
          const fromView = yield* readBy(
            call("POST", `/v1/app-sessions/${String(session)}/call`, {
              local: true,
              body: { name: "sendEmail", arguments: { to: "b@c.d" } }
            })
          )
          expect(fromView.answer.body).toMatchObject({ structuredContent: { ok: true } })
          expect(fromView.read).toEqual(["sendEmail"])
        }

        const delegated = yield* readBy(execute("gmail__work", "sendEmail"))
        expect(delegated.answer.body).toMatchObject({
          status: "succeeded",
          app: { resourceUri: "ui://gmail__work/mail/view.html" }
        })
        expect(delegated.read).toEqual(["sendEmail"])

        const lacking = yield* readBy(execute("shared__gmail__nowhere", "sendEmail"))
        expect(lacking.answer.body["reason"]).toBe(
          "This profile has no connection shared__gmail__nowhere. The aliases it can call are: " +
            "shared__gmail__archive, shared__gmail__work, gmail__work"
        )
        expect(lacking.read).toEqual(["sendEmail"])

        const asked = yield* readBy(execute("shared__gmail__work", "deleteEmail"))
        const approved = yield* readBy(
          call("POST", `/v1/approvals/${String(asked.answer.body["approvalId"])}/approve`, { local: true, body: {} })
        )
        expect(approved.answer.body).toMatchObject({ outcome: { status: "succeeded" } })
        expect([asked.read, approved.read]).toEqual([["deleteEmail"], ["deleteEmail"]])

        expect(calls.map(({ address }) => address)).toEqual([
          "tools.gmail.org.work.sendEmail",
          "tools.gmail.org.work.sendEmail",
          "tools.gmail.org.archive.sendEmail",
          "tools.gmail.org.archive.sendEmail",
          "tools.gmail.user:sebastian.work.sendEmail",
          "tools.gmail.org.work.deleteEmail"
        ])
      }).pipe(Effect.provide(testServices))
  )

  it.effect("a delegated tool runs on the subject's own connection once it exists", () =>
    Effect.gen(function* () {
      const { call, calls, profile } = yield* setup({
        template: true,
        connections: [{ integration: "gmail", name: "work" }],
        tools: [{ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail" }]
      })

      const response = yield* call("POST", "/v1/execute", {
        secret: yield* keyFor(call, profile.id, "sebastian"),
        body: { alias: "gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })

      expect(response.status).toBe(200)
      expect(response.body["status"]).toBe("succeeded")
      expect(calls).toEqual([{ address: "tools.gmail.user:sebastian.work.sendEmail", input: { to: "a@b.c" } }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("filters the caller's tools by integration and connection", () =>
    Effect.gen(function* () {
      const { call, store, profile } = yield* setup({
        catalog: [
          stubTool({ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail" }),
          stubTool({ address: "tools.gmail.user:sebastian.personal.readEmail", name: "readEmail" }),
          stubTool({ address: "tools.slack.user:sebastian.team.postMessage", name: "postMessage" })
        ]
      })
      const personal = {
        ...connection,
        name: ConnectionName.make("personal")
      }
      const slack = {
        ...connection,
        integration: IntegrationSlug.make("slack"),
        name: ConnectionName.make("team")
      }
      const routes = [
        { connection, tool: ToolName.make("sendEmail"), decision: "allow" as const },
        { connection: personal, tool: ToolName.make("readEmail"), decision: "allow" as const },
        { connection: slack, tool: ToolName.make("postMessage"), decision: "require_approval" as const }
      ]
      yield* store.replaceProfileTools(profile.id, routes)

      const gmail = yield* call("GET", "/v1/tools?integration=gmail")
      expect(Schema.decodeUnknownSync(JsonRows)(gmail.body["tools"]).map((tool) => tool["tool"])).toEqual([
        "readEmail",
        "sendEmail"
      ])

      const work = yield* call("GET", "/v1/tools?integration=gmail&connection=work")
      expect(work.body["tools"]).toMatchObject([
        {
          tool: "sendEmail",
          connection: { integration: "gmail", name: "work" }
        }
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("lists event types under the profile's aliases and polls one on the connection its alias names", () =>
    Effect.gen(function* () {
      const received = {
        owner: "user:sebastian" as const,
        integration: IntegrationSlug.make("gmail"),
        connection: ConnectionName.make("work"),
        name: "email.received",
        description: "A message arrived",
        delivery: ["poll", "webhook"] as const,
        capturedAt: 0
      }
      const elsewhere = { ...received, integration: IntegrationSlug.make("calendar"), name: "event.created" }
      const { call, polls } = yield* setup({ eventTypes: [received, elsewhere] })
      const alias = "user__sebastian__gmail__work"

      const listed = yield* call("GET", "/v1/event-types")
      const polled = yield* call("POST", "/v1/event-types/poll", {
        body: { alias, name: "email.received", arguments: { from: "*@example.com" }, cursor: null }
      })
      const unreachable = yield* call("POST", "/v1/event-types/poll", {
        body: { alias: "shared__calendar__main", name: "event.created" }
      })

      expect(listed.body["eventTypes"]).toEqual([
        { alias, name: "email.received", description: "A message arrived", delivery: ["poll", "webhook"] }
      ])
      expect({ status: polled.status, body: polled.body }).toEqual({
        status: 200,
        body: { events: [], cursor: "next", truncated: false, hasMore: false }
      })
      expect(polls).toEqual([
        {
          connection: { owner: "user:sebastian", integration: "gmail", name: "work" },
          poll: { name: "email.received", arguments: { from: "*@example.com" }, cursor: null }
        }
      ])
      expect({ status: unreachable.status, code: unreachable.body["_tag"] }).toEqual({ status: 404, code: "NotFound" })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tells a poll whose arguments the server refused apart from a server that failed", () =>
    Effect.gen(function* () {
      const poll = (failWith: EventsRefused) =>
        Effect.gen(function* () {
          const { call } = yield* setup({ failWith })
          const response = yield* call("POST", "/v1/event-types/poll", {
            body: { alias: "user__sebastian__gmail__work", name: "email.received" }
          })
          return { status: response.status, code: response.body["_tag"] }
        })
      const refused = (refusal: EventsRefused["refusal"], code: number) =>
        new EventsRefused({ endpoint: "https://gmail.example/mcp", method: "events/poll", refusal, code, detail: "no" })
      expect(yield* poll(refused("invalid_params", -32602))).toEqual({ status: 400, code: "InvalidInput" })
      expect(yield* poll(refused("not_found", -32023))).toEqual({ status: 502, code: "McpServerFailed" })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("answers a retried call with the outcome its idempotency key already got", () =>
    Effect.gen(function* () {
      const { call, calls } = yield* setup()
      const send = (to: string) =>
        call("POST", "/v1/execute", {
          body: {
            alias: "user__sebastian__gmail__work",
            tool: "sendEmail",
            arguments: { to },
            idempotencyKey: "run-1/call-3"
          }
        })

      const first = yield* send("a@b.c")
      const retry = yield* send("a@b.c")
      const reused = yield* send("x@y.z")

      expect([first.status, retry.status, retry.body]).toEqual([200, 200, first.body])
      expect(reused.status).toBe(400)
      expect(reused.body["error"]).toMatchObject({
        _tag: "InvalidInput",
        field: "idempotencyKey",
        problem: expect.stringContaining("run-1/call-3")
      })
      expect(calls).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("rejects arguments the tool's schema refuses before freezing an approval", () =>
    Effect.gen(function* () {
      const { call, calls, store } = yield* setup({ decision: "require_approval" })

      const response = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: 5 } }
      })

      expect(response.status).toBe(400)
      expect(response.body["status"]).toBe("invalid")
      expect(response.body["error"]).toMatchObject({
        _tag: "InvalidInput",
        field: "arguments",
        issues: [expect.objectContaining({ path: "to" })]
      })
      expect(calls).toHaveLength(0)
      expect(yield* store.listApprovals(defaultTenantId, "pending")).toHaveLength(0)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("shows an administrator what a recorded call was made with", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const sent = { to: "a@b.c", subject: "Launch" }
      yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: sent }
      })

      const { records } = Schema.decodeUnknownSync(
        Schema.Struct({ records: Schema.Array(Schema.Struct({ id: Schema.String, argumentsPreview: Schema.String })) })
      )((yield* call("GET", "/v1/audit")).body)
      expect(records.map((record) => record.argumentsPreview)).toEqual(["to: a@b.c · subject: Launch"])
      expect((yield* call("GET", `/v1/audit/${records[0]?.id}`)).body["arguments"]).toEqual(sent)

      const missing = yield* call("GET", "/v1/audit/nope")
      expect(missing.status).toBe(404)
      expect(missing.body).toMatchObject({ _tag: "NotFound", resource: "audit-record" })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a call through a connection that does not exist names the ones that do", () =>
    Effect.gen(function* () {
      const { call, calls, store } = yield* setup()

      for (const alias of ["gmail", "Gmail/work"]) {
        const response = yield* call("POST", "/v1/execute", { body: { alias, tool: "sendEmail", arguments: {} } })

        expect(response.status).toBe(403)
        expect(response.body["status"]).toBe("denied")
        expect(String(response.body["reason"])).toContain(`no connection ${alias}`)
        expect(String(response.body["reason"])).toContain("user__sebastian__gmail__work")
      }

      expect(calls).toHaveLength(0)
      expect((yield* store.listAudit(defaultTenantId, {})).map(({ alias, outcome }) => [alias, outcome])).toEqual(
        expect.arrayContaining([
          ["gmail", "denied"],
          ["Gmail/work", "denied"]
        ])
      )
    }).pipe(Effect.provide(testServices))
  )

  it.effect("reports a vendor failure as 502 rather than a denial", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({
        failWith: new ToolCallFailed({
          tool: "sendEmail",
          reason: "unavailable",
          detail: "vendor exploded",
          upstreamStatus: 500,
          mayHaveWritten: true
        })
      })

      const response = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })

      expect(response.status).toBe(502)
      expect(response.body["status"]).toBe("failed")
      expect(response.body["error"]).toMatchObject({
        _tag: "ToolCallFailed",
        tool: "sendEmail",
        reason: "unavailable",
        upstreamStatus: 500,
        mayHaveWritten: true,
        retryable: false,
        hint: "The call may have taken effect; check before repeating it"
      })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("answers a name it cannot use with a 400 that names the field", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const refused = [
        yield* call("POST", "/v1/connections", { body: { integration: "gmail", connection: "My Work" } }),
        yield* call("POST", "/v1/connections/oauth", { body: { integration: "gmail", connection: "My Work" } }),
        yield* call("GET", "/v1/integrations/gmail/tools/sendEmail?connection=My%20Work"),
        yield* call("POST", "/v1/integrations/discover", { body: { url: "https://a.example", slug: "My Service" } }),
        yield* call("POST", "/v1/execute", { body: { alias: "shared__gmail__work", tool: "" } }),
        yield* call("GET", "/v1/audit?tool=")
      ]

      expect(refused.map(({ status, body }) => [status, body["_tag"], String(body["problem"]).split(":")[0]])).toEqual([
        [400, "InvalidInput", "connection"],
        [400, "InvalidInput", "connection"],
        [400, "InvalidInput", "connection"],
        [400, "InvalidInput", "slug"],
        [400, "InvalidInput", "tool"],
        [400, "InvalidInput", "tool"]
      ])
      expect(refused[0]?.body["message"]).toContain("lowercase letters and digits")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("stops reading a body past the limit when the request does not declare its length", () =>
    Effect.gen(function* () {
      const { handle, key, store } = yield* setup({ capabilities: ["administer_gateway"], maxBodyBytes: 64 })
      const pulled: Array<number> = []
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          pulled.push(1)
          controller.enqueue(new TextEncoder().encode(pulled.length === 1 ? '{"name":"' : "x".repeat(32)))
          if (pulled.length === 100) controller.close()
        }
      })

      const response = yield* Effect.promise(() =>
        handle(
          new Request("http://gateway.test/v1/profiles", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
            body
          })
        )
      )

      expect(response.status).toBe(413)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "PayloadTooLarge", limitBytes: 64 })
      expect(pulled.length).toBeLessThan(100)
      expect(yield* store.listProfiles(defaultTenantId)).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("keeps an uploaded file for the key's calls, and none past the size limit", () =>
    Effect.gen(function* () {
      const blobs = yield* BlobStore
      const { handle, key } = yield* setup({ blobs, maxBodyBytes: 64 })
      const send = (method: string, path: string, init: RequestInit = {}) =>
        Effect.promise(() =>
          handle(
            new Request(`http://gateway.test${path}`, {
              method,
              headers: { "content-type": "application/octet-stream", authorization: `Bearer ${key.secret}` },
              ...init
            })
          )
        )

      const content = new Uint8Array(200_000).map((_, index) => index % 251)
      const query = new URLSearchParams({ filename: "Übersicht.pdf", contentType: "application/pdf" })
      const uploaded = yield* send("POST", `/v1/blobs?${query}`, { body: content })
      expect(uploaded.status).toBe(200)
      const { uri } = yield* Effect.promise(() => uploaded.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(UploadedFile))
      )
      const id = Option.getOrThrow(blobIdOf(uri))
      expect((yield* blobs.open(id)).metadata).toEqual({
        filename: "Übersicht.pdf",
        contentType: "application/pdf",
        bytes: content.length
      })
      expect(yield* blobs.readAll(id)).toEqual(content)

      const piece = new Uint8Array(1024 * 1024)
      let sent = 0
      const endless = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          sent += piece.length
          controller.enqueue(piece)
        }
      })
      const refused = yield* send("POST", "/v1/blobs", { body: endless })
      expect(refused.status).toBe(413)
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        _tag: "PayloadTooLarge",
        limitBytes: maxUploadBytes
      })
      expect(sent).toBeLessThan(maxUploadBytes * 2)
    }).pipe(Effect.provide([testServices, BlobStore.temporaryLayer]))
  )

  it.effect("provisioning does not imply gateway administration", () =>
    Effect.gen(function* () {
      const { call, profile } = yield* setup({ capabilities: ["provision_connections"] })

      for (const [method, route] of [
        ["GET", "/v1/integrations"],
        ["POST", "/v1/integrations/discover"],
        ["GET", "/v1/connections"]
      ] as const) {
        const response = yield* call(method, route, { body: {} })
        expect(`${route} -> ${response.status}`).not.toBe(`${route} -> 403`)
      }

      for (const [method, route] of [
        ["GET", "/v1/overview"],
        ["GET", "/v1/profiles"],
        ["POST", "/v1/profiles"],
        ["GET", `/v1/profiles/${profile.id}/tools`],
        ["POST", `/v1/profiles/${profile.id}/tools`],
        ["POST", `/v1/profiles/${profile.id}/keys`],
        ["GET", "/v1/approvals"],
        ["GET", "/v1/audit"],
        ["GET", "/v1/audit/some-call"]
      ] as const) {
        const response = yield* call(method, route, { body: {} })
        expect(`${route} -> ${response.status}`).toBe(`${route} -> 403`)
      }
    }).pipe(Effect.provide(testServices))
  )

  it.effect("summarizes dashboard readiness without per-profile requests", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({
        connections: [],
        capabilities: ["provision_connections", "administer_gateway"]
      })
      const response = yield* call("GET", "/v1/overview")
      expect(response.status).toBe(200)
      expect(response.body).toEqual({
        connections: 0,
        profiles: 1,
        profileTools: 1,
        keys: 1,
        pendingApprovals: 0,
        recentActivity: []
      })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("does not let one profile read another's frozen call", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup({ decision: "require_approval" })
      const frozen = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      const approvalId = String(frozen.body["approvalId"])

      const other = yield* profileWithKey(store, "someone-else", [sendEmailOn(connection, "require_approval")])

      expect((yield* call("GET", `/v1/approvals/${approvalId}`)).status).toBe(200)
      const peek = yield* call("GET", `/v1/approvals/${approvalId}`, { secret: other.key.secret })
      expect(peek.status).toBe(404)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("issues a named key exactly once and never returns it again", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const profileResponse = yield* call("POST", "/v1/profiles", { body: { name: "sandbox" } })
      expect(profileResponse.status).toBe(201)
      const profileId = ProfileId.make(String(profileResponse.body["id"]))

      expect((yield* call("POST", `/v1/profiles/${profileId}/keys`, { body: { name: "  " } })).status).toBe(400)
      const keyResponse = yield* call("POST", `/v1/profiles/${profileId}/keys`, { body: { name: " Cursor " } })
      expect(keyResponse.status).toBe(201)
      expect(keyResponse.body).toMatchObject({ profileId, name: "Cursor" })
      const secret = String(keyResponse.body["secret"])
      expect(secret).toMatch(/^igk_/)

      const stored = yield* store.listApiKeys(profileId)
      expect(stored.map((key) => key.name)).toEqual(["Cursor"])
      expect(JSON.stringify(stored)).not.toContain(secret)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("manages reusable approval destinations and profile assignments", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const createdProfile = yield* call("POST", "/v1/profiles", { body: { name: "notified" } })
      const profileId = String(createdProfile.body["id"])
      const created = yield* call("POST", "/v1/approval-destinations", {
        body: { name: "phone", url: "https://notify.example/approvals" }
      })
      expect(created.status).toBe(201)
      expect(String(created.body["signingSecret"])).toMatch(/^igs_/)
      const destination = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(created.body["destination"])
      const destinationId = destination.id
      const assigned = yield* call("POST", `/v1/profiles/${profileId}/approval-destinations`, {
        body: { destinationIds: [destinationId] }
      })
      expect(assigned.body["destinationIds"]).toEqual([destinationId])
      const listed = yield* call("GET", "/v1/approval-destinations")
      expect(listed.body["destinations"]).toHaveLength(1)

      const again = { body: { name: "phone", url: "https://notify.example/elsewhere" } }
      const duplicate = yield* call("POST", "/v1/approval-destinations", again)
      expect(duplicate.status).toBe(409)
      expect(duplicate.body).toMatchObject({ _tag: "AlreadyExists", resource: "approval-destination", id: "phone" })
      yield* call("DELETE", `/v1/approval-destinations/${destinationId}`)
      expect((yield* call("POST", "/v1/approval-destinations", again)).status).toBe(201)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("issues a key only for a person the profile acts for", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const created = yield* call("POST", "/v1/profiles", { body: { name: "alice-only", subjects: ["alice"] } })
      const id = String(created.body["id"])
      yield* call("POST", "/v1/subjects", { body: { id: "alice" } })
      yield* call("POST", "/v1/subjects", { body: { id: "bob" } })
      const issue = (subject: string) =>
        call("POST", `/v1/profiles/${id}/keys`, { body: { name: "assistant", subject } })

      expect((yield* issue("alice")).body["subject"]).toBe("alice")
      expect((yield* issue("bob")).status).toBe(400)
      expect((yield* issue("nobody")).status).toBe(404)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("sets how long calls wait and who a profile acts for, keeping both when a client leaves them out", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const created = yield* call("POST", "/v1/profiles", {
        body: { name: "vm-bot", approvalExpiryMinutes: null, subjects: ["alice"] }
      })
      expect(created.status).toBe(201)
      expect([created.body["approvalExpiryMinutes"], created.body["subjects"]]).toEqual([null, ["alice"]])
      const id = String(created.body["id"])

      const untouched = yield* call("POST", `/v1/profiles/${id}/settings`, {
        body: {
          capabilities: [],
          approvalMethod: "link",
          approvalGroupWindowMinutes: 0,
          includeNewTools: false
        }
      })
      const changed = yield* call("POST", `/v1/profiles/${id}/settings`, {
        body: {
          capabilities: [],
          approvalMethod: "link",
          approvalGroupWindowMinutes: 0,
          includeNewTools: false,
          approvalExpiryMinutes: 60,
          subjects: "any"
        }
      })

      expect([untouched.body["approvalExpiryMinutes"], untouched.body["subjects"]]).toEqual([null, ["alice"]])
      expect([changed.body["approvalExpiryMinutes"], changed.body["subjects"]]).toEqual([60, "any"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("copies a profile into one that changes independently of its source", () =>
    Effect.gen(function* () {
      const { call, store, profile } = yield* setup({
        decision: "require_approval",
        capabilities: ["provision_connections", "administer_gateway"]
      })
      const destination = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
        (yield* call("POST", "/v1/approval-destinations", {
          body: { name: "phone", url: "https://notify.example/approvals" }
        })).body["destination"]
      )
      yield* call("POST", `/v1/profiles/${profile.id}/approval-destinations`, {
        body: { destinationIds: [destination.id] }
      })

      const copied = yield* call("POST", "/v1/profiles", { body: { name: "copy", copyFrom: profile.id } })
      expect(copied.status).toBe(201)
      expect(copied.body).toMatchObject({ capabilities: profile.capabilities })
      const copyId = ProfileId.make(String(copied.body["id"]))
      expect((yield* call("GET", `/v1/profiles/${copyId}/approval-destinations`)).body["destinationIds"]).toEqual([
        destination.id
      ])
      expect((yield* store.listProfileTools(copyId)).map(({ tool, decision }) => ({ tool, decision }))).toEqual([
        { tool: "sendEmail", decision: "require_approval" }
      ])

      const replaced = yield* call("POST", `/v1/profiles/${copyId}/tools`, {
        body: {
          tools: [
            {
              connection: { owner: "user", subject: "sebastian", integration: "gmail", name: "work" },
              tool: "sendEmail",
              decision: "allow"
            }
          ]
        }
      })
      expect(replaced.status).toBe(200)
      yield* call("POST", `/v1/profiles/${copyId}/approval-destinations`, { body: { destinationIds: [] } })

      expect((yield* store.listProfileTools(profile.id)).map(({ decision }) => decision)).toEqual(["require_approval"])
      expect((yield* call("GET", `/v1/profiles/${profile.id}/approval-destinations`)).body["destinationIds"]).toEqual([
        destination.id
      ])
      expect((yield* call("POST", "/v1/profiles", { body: { name: "orphan", copyFrom: "missing" } })).status).toBe(404)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("streams what changed to a dashboard following /v1/events", () =>
    Effect.gen(function* () {
      const { call, handle, key } = yield* setup({
        decision: "require_approval",
        capabilities: ["provision_connections", "administer_gateway"]
      })
      const response = yield* Effect.promise(() =>
        handle(new Request("http://gateway.test/v1/events", { headers: { authorization: `Bearer ${key.secret}` } }))
      )
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      const reader = response.body?.getReader()
      if (reader === undefined) throw new Error("/v1/events answered without a body")
      const decoder = new TextDecoder()
      let received = ""
      const readUntil = (fragment: string) =>
        Effect.promise(async () => {
          while (!received.includes(fragment)) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error(`/v1/events ended before ${fragment}: ${received}`)
            received += decoder.decode(chunk.value)
          }
        }).pipe(Effect.timeout("5 seconds"))

      yield* readUntil(`"_tag":"Connected"`)
      const frozen = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      yield* readUntil(`"resource":"approvals","ids":["${String(frozen.body["approvalId"])}"]`)
      yield* readUntil(`"resource":"audit"`)
      yield* Effect.promise(() => reader.cancel())
    }).pipe(Effect.provide(testServices))
  )

  it.effect("returns an authenticated dashboard link with a pending invocation", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({
        decision: "require_approval",
        dashboardUrl: "https://gateway.example"
      })
      const response = yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      expect(response.body["approvalUrl"]).toBe(
        `https://gateway.example/approvals?approval=${String(response.body["approvalId"])}`
      )
    }).pipe(Effect.provide(testServices))
  )
})
