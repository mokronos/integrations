import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Layer, Option, Predicate, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { IdempotencyKey, type Json, whenPresent, whenPresentMap } from "@integragents/contracts"
import {
  AuthTemplateSlug,
  Integrations,
  McpClient,
  stubbedLayer,
  unavailableHttpClientLayer
} from "@integragents/integrations"
import type { BlobStore } from "@integragents/integrations"
import {
  aliasForConnection,
  approveApproval,
  ConnectionName,
  decideWaitingApproval,
  denyApproval,
  defaultTenantId,
  IntegrationSlug,
  invokeAsProfile,
  newProfileId,
  notifyingDecisions,
  runMaintenance,
  SubjectId,
  ToolName,
  unattributedOrigin
} from "../src/index.ts"
import type { ConnectionRef, CreateProfileInput, GatewayStore, Profile, ToolDecision } from "../src/index.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const sandbox = IntegrationSlug.make("sandbox")
const runCommand = ToolName.make("run_command")
const sandboxConnection: ConnectionRef = { owner: "org", integration: sandbox, name: ConnectionName.make("default") }
const alias = aliasForConnection(sandboxConnection)
const alice = SubjectId.make("alice")
const bob = SubjectId.make("bob")

const seenBy = (seen: Array<Json>) =>
  Layer.mock(McpClient)({
    listTools: () =>
      Effect.succeed({
        era: "modern" as const,
        instructions: "",
        ttlMs: Option.none(),
        tools: [
          {
            name: "run_command",
            description: "Run a shell command",
            inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }
          }
        ]
      }),
    callTool: (_server, _credential, _tool, input) =>
      Effect.sync(() => {
        const failed = Predicate.hasProperty(input, "command") && input.command === "fail"
        if (!failed) seen.push(input)
        return {
          kind: "complete" as const,
          declined: [],
          toolsChanged: false,
          result: failed
            ? { isError: true, content: [{ type: "text", text: "disk full" }] }
            : { structuredContent: { exitCode: 0, ran: input }, content: [] }
        }
      })
  })

/** The real integrations with a sandbox server whose commands land in `seen`; `fail` fails. */
const sandboxLayer = (seen: Array<Json>) =>
  Layer.mergeAll(stubbedLayer(seenBy(seen)), unavailableHttpClientLayer, testServices)

const unusedBlobs: BlobStore["Service"] = {
  write: () => Effect.die("unused"),
  readAll: () => Effect.die("unused"),
  open: () => Effect.die("unused"),
  expire: () => Effect.succeed(0)
}

const harness = Effect.fnUntraced(function* (
  options: {
    readonly decision?: ToolDecision
    readonly profile?: Partial<CreateProfileInput>
  } = {}
) {
  let notifications = 0
  const store = notifyingDecisions(
    yield* gatewayStore("gateway-invoke-"),
    Effect.sync(() => {
      notifications += 1
    }).pipe(Effect.withSpan("delivering"))
  )
  const integrations = yield* Integrations
  yield* integrations.addMcp({
    endpoint: "https://sandbox.example.com/mcp",
    name: "Sandbox",
    slug: sandbox,
    probe: {
      connected: true,
      requiresAuthentication: false,
      requiresOAuth: false,
      supportsDynamicRegistration: false,
      scopes: [],
      name: "Sandbox",
      slug: "sandbox",
      era: "modern",
      serverName: "Sandbox",
      instructions: null
    }
  })
  yield* integrations.createConnection({ ...sandboxConnection, template: AuthTemplateSlug.make("none") })
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "vm-agent",
    capabilities: [],
    tools: [{ connection: sandboxConnection, tool: runCommand, decision: options.decision ?? "allow" }],
    ...options.profile
  })
  const dependencies = { store, integrations, retentionDays: 30 }
  const invoke = (
    command: string,
    extra: { readonly subject?: typeof alice; readonly profile?: Profile; readonly key?: string } = {}
  ) =>
    invokeAsProfile(dependencies, {
      profile: extra.profile ?? profile,
      origin: unattributedOrigin,
      alias,
      tool: runCommand,
      arguments: { command },
      ...whenPresent("subject", extra.subject),
      ...whenPresentMap("idempotencyKey", extra.key, IdempotencyKey.make)
    })
  return { store, profile, dependencies, invoke, notifications: () => notifications }
})

/** Records written in the same millisecond have no order between them, so only what was recorded is compared. */
const auditOf = (store: GatewayStore) =>
  Effect.map(store.listAudit(defaultTenantId, {}), (records) =>
    records.map((record) => [record.outcome, record.approval, record.message]).toSorted()
  )

describe("calls through the gateway", () => {
  it.effect("an approved call runs after the decision, and both are recorded", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { store, dependencies, invoke } = yield* harness({ decision: "require_approval" })

      const pending = yield* invoke("rm -rf build")
      if (pending.status !== "pending") return yield* Effect.die(`expected pending, got ${pending.status}`)
      expect(seen).toEqual([])

      const { outcome } = yield* approveApproval(dependencies, {
        tenantId: defaultTenantId,
        id: pending.approvalId,
        decidedBy: "operator@example.com"
      })

      expect(outcome).toMatchObject({ status: "succeeded", result: { exitCode: 0, ran: { command: "rm -rf build" } } })
      expect(seen).toEqual([{ command: "rm -rf build" }])
      expect(yield* auditOf(store)).toEqual(
        [
          ["pending", null, `approval ${pending.approvalId}`],
          ["succeeded", "approved", "approved by operator@example.com"]
        ].toSorted()
      )
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("an approved call that fails keeps its failure, on the approval and for the caller's repeat", () =>
    Effect.gen(function* () {
      const { dependencies, invoke } = yield* harness({ decision: "require_approval" })
      const pending = yield* invoke("fail")
      if (pending.status !== "pending") return yield* Effect.die(`expected pending, got ${pending.status}`)

      const { approval, outcome } = yield* approveApproval(dependencies, {
        tenantId: defaultTenantId,
        id: pending.approvalId,
        decidedBy: "ann"
      })
      const repeat = yield* invoke("fail")

      const failure = {
        _tag: "ToolCallFailed",
        tool: "run_command",
        reason: "tool_error",
        detail: "disk full"
      }
      expect(outcome).toMatchObject({ status: "failed", error: failure })
      expect(approval).toMatchObject({ error: outcome.status === "failed" ? outcome.message : null, failure })
      expect(repeat).toEqual(outcome)
    }).pipe(Effect.provide(sandboxLayer([])))
  )

  it.effect("a call nobody decided in time cannot be approved any more, and never runs", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { dependencies, invoke } = yield* harness({ decision: "require_approval" })
      const pending = yield* invoke("rm -rf build")
      if (pending.status !== "pending") return yield* Effect.die(`expected pending, got ${pending.status}`)
      yield* TestClock.adjust("365 days")

      const decide = Effect.flip(
        approveApproval(dependencies, { tenantId: defaultTenantId, id: pending.approvalId, decidedBy: "ann" })
      )
      expect(yield* decide).toMatchObject({ _tag: "ApprovalConflict", state: "expired" })
      expect(yield* decide).toMatchObject({ _tag: "ApprovalConflict", state: "expired" })
      expect(seen).toEqual([])
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("the same command for two people waits for two decisions", () =>
    Effect.gen(function* () {
      const { invoke } = yield* harness({ decision: "require_approval" })

      const forAlice = yield* invoke("reboot", { subject: alice })
      const forBob = yield* invoke("reboot", { subject: bob })
      const aliceAgain = yield* invoke("reboot", { subject: alice })

      const ids = [forAlice, forBob, aliceAgain].map((outcome) =>
        outcome.status === "pending" ? outcome.approvalId : outcome.status
      )
      expect(ids[0]).not.toEqual(ids[1])
      expect(ids[2]).toEqual(ids[0])
    }).pipe(Effect.provide(sandboxLayer([])))
  )
})

describe("what a profile may do", () => {
  it.effect("acts only for the subjects the profile names, and records the refusal", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { store, invoke } = yield* harness({ profile: { subjects: [alice] } })

      const forBob = yield* invoke("whoami", { subject: bob })
      const forAlice = yield* invoke("whoami", { subject: alice })
      const forNobody = yield* invoke("whoami")

      expect([forBob.status, forAlice.status, forNobody.status]).toEqual(["denied", "succeeded", "succeeded"])
      expect(forBob.status === "denied" ? forBob.reason : "").toContain("bob")
      expect(seen).toHaveLength(2)
      expect((yield* auditOf(store)).filter(([outcome]) => outcome === "denied")).toEqual([
        ["denied", null, expect.stringContaining("bob")]
      ])
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("acts for anyone unless the profile says otherwise, and the setting can change", () =>
    Effect.gen(function* () {
      const { store, profile, invoke } = yield* harness()
      expect(profile.subjects).toBe("any")

      const updated = yield* store.updateProfileSettings(defaultTenantId, profile.id, {
        capabilities: profile.capabilities,
        approvalMethod: profile.approvalMethod,
        approvalGroupWindowMinutes: profile.approvalGroupWindowMinutes,
        includeNewTools: profile.includeNewTools,
        approvalExpiryMinutes: profile.approvalExpiryMinutes,
        subjects: [bob]
      })

      expect(updated.subjects).toEqual([bob])
      expect((yield* invoke("whoami", { subject: alice, profile: updated })).status).toBe("denied")
    }).pipe(Effect.provide(sandboxLayer([])))
  )

  it.effect("holds a call as long as its profile says, or until someone decides", () =>
    Effect.gen(function* () {
      const brief = yield* harness({ decision: "require_approval", profile: { approvalExpiryMinutes: 5 } })
      const patient = yield* harness({ decision: "require_approval", profile: { approvalExpiryMinutes: null } })
      expect(brief.profile.approvalExpiryMinutes).toBe(5)
      expect(patient.profile.approvalExpiryMinutes).toBeNull()

      const before = yield* Clock.currentTimeMillis
      const short = yield* brief.invoke("deploy")
      const forever = yield* patient.invoke("deploy")
      if (short.status !== "pending" || forever.status !== "pending") return yield* Effect.die("expected pending")

      expect(short.expiresAt).toEqual(new Date(before + 5 * 60_000))
      expect(forever.expiresAt).toBeNull()

      const yearsLater = new Date(before + 10 * 365 * 24 * 60 * 60_000)
      yield* brief.store.expireApprovals(yearsLater)
      yield* patient.store.expireApprovals(yearsLater)
      expect((yield* brief.store.getApproval(defaultTenantId, short.approvalId))?.status).toBe("expired")
      const waiting = yield* patient.store.getApproval(defaultTenantId, forever.approvalId)
      expect([waiting?.status, waiting?.expiresAt]).toEqual(["pending", null])

      const { outcome } = yield* approveApproval(patient.dependencies, {
        tenantId: defaultTenantId,
        id: forever.approvalId,
        decidedBy: "operator"
      })
      expect(outcome.status).toBe("succeeded")
    }).pipe(Effect.provide(sandboxLayer([])))
  )
})

describe("hearing that a call was decided", () => {
  it.effect("on approval and on denial", () =>
    Effect.gen(function* () {
      const { dependencies, invoke, notifications, store } = yield* harness({ decision: "require_approval" })
      const first = yield* invoke("make")
      const second = yield* invoke("make clean")
      if (first.status !== "pending" || second.status !== "pending") return yield* Effect.die("expected pending")

      yield* approveApproval(dependencies, { tenantId: defaultTenantId, id: first.approvalId, decidedBy: "ann" })
      expect(notifications()).toBe(1)
      yield* denyApproval(store, { tenantId: defaultTenantId, id: second.approvalId, decidedBy: "ben" })
      expect(notifications()).toBe(2)
    }).pipe(Effect.provide(sandboxLayer([])))
  )

  it.effect("when a call expires, whether a sweep or a late decision finds it", () =>
    Effect.gen(function* () {
      const { dependencies, invoke, notifications, store } = yield* harness({
        decision: "require_approval",
        profile: { approvalExpiryMinutes: 1 }
      })
      const swept = yield* invoke("sleep 1")
      yield* TestClock.adjust("30 seconds")
      const late = yield* invoke("sleep 2")
      if (swept.status !== "pending" || late.status !== "pending") return yield* Effect.die("expected pending")

      yield* store.expireApprovals(swept.expiresAt ?? new Date())
      expect(notifications()).toBe(1)
      yield* TestClock.adjust("2 minutes")
      const refused = yield* Effect.flip(
        approveApproval(dependencies, { tenantId: defaultTenantId, id: late.approvalId, decidedBy: "ann" })
      )

      expect(refused._tag).toBe("ApprovalConflict")
      expect(notifications()).toBe(2)
      yield* store.expireApprovals(new Date(yield* Clock.currentTimeMillis))
      expect(notifications()).toBe(2)
    }).pipe(Effect.provide(sandboxLayer([])))
  )

  it.effect("when its profile is revoked, and when a human approves and saves the approval", () =>
    Effect.gen(function* () {
      const { profile, dependencies, invoke, notifications, store } = yield* harness({ decision: "require_approval" })
      const remembered = yield* invoke("ls")
      if (remembered.status !== "pending") return yield* Effect.die("expected pending")
      yield* decideWaitingApproval(dependencies, {
        tenantId: defaultTenantId,
        id: remembered.approvalId,
        verdict: "approve",
        decidedBy: "ann (in-client approval)",
        remember: true,
        relay: false
      })
      expect(notifications()).toBe(1)
      const cancelled = yield* invoke("rm -rf /")
      if (cancelled.status !== "pending") return yield* Effect.die("expected pending")

      yield* store.revokeProfile(defaultTenantId, profile.id)
      yield* store.cancelApprovalsForProfile(profile.id)

      expect(notifications()).toBe(2)
    }).pipe(Effect.provide(sandboxLayer([])))
  )
})

describe("a call whose execution was interrupted", () => {
  it.effect("is settled as unknown once its claim outlives the lease, never run again, and reported", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { store, invoke, notifications } = yield* harness({ decision: "require_approval" })
      const crashed = yield* invoke("migrate the database")
      const running = yield* invoke("long backup")
      if (crashed.status !== "pending" || running.status !== "pending") return yield* Effect.die("expected pending")
      // The process that claimed this one stopped before it recorded what happened.
      yield* store.claimApproval({ tenantId: defaultTenantId, id: crashed.approvalId, decidedBy: "ann" })
      yield* TestClock.adjust("50 minutes")
      yield* store.claimApproval({ tenantId: defaultTenantId, id: running.approvalId, decidedBy: "ann" })
      yield* TestClock.adjust("20 minutes")

      const report = yield* runMaintenance(store, unusedBlobs)

      expect(report.interruptedApprovals).toBe(1)
      const settled = yield* store.getApproval(defaultTenantId, crashed.approvalId)
      expect([settled?.status, settled?.error]).toEqual(["approved", expect.stringContaining("outcome unknown")])
      expect((yield* store.getApproval(defaultTenantId, running.approvalId))?.status).toBe("executing")
      expect(notifications()).toBe(1)
      expect((yield* auditOf(store)).filter(([outcome]) => outcome === "failed")).toEqual([
        ["failed", "approved", expect.stringContaining("outcome unknown")]
      ])
      const retried = yield* invoke("migrate the database")
      expect(retried.status === "failed" ? retried.message : retried.status).toContain("outcome unknown")
      expect(seen).toEqual([])
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("is settled as unknown also when it ran again on an answer, after its question was collected", () =>
    Effect.gen(function* () {
      const { store, invoke } = yield* harness({ decision: "require_approval" })
      const asking = yield* invoke("deploy")
      if (asking.status !== "pending") return yield* Effect.die("expected pending")
      const call = { tenantId: defaultTenantId, id: asking.approvalId }
      yield* store.claimApproval({ ...call, decidedBy: "ann" })
      yield* store.settleApproval({
        ...call,
        status: "approved",
        decidedBy: "ann",
        result: null,
        error: null,
        question: { inputRequests: {}, requestState: "where to" }
      })
      yield* store.collectApproval(defaultTenantId, asking.approvalId)
      yield* store.resumeApproval({ ...call, requestState: "where to" })
      yield* TestClock.adjust("70 minutes")

      const report = yield* runMaintenance(store, unusedBlobs)

      expect(report.interruptedApprovals).toBe(1)
      const settled = yield* store.getApproval(defaultTenantId, asking.approvalId)
      expect([settled?.status, settled?.error]).toEqual(["approved", expect.stringContaining("outcome unknown")])
    }).pipe(Effect.provide(sandboxLayer([])))
  )
})

describe("a maintenance sweep", () => {
  it.effect("is one span that says what it found, and what follows from that is traced", () => {
    const spans: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        spans.push(span)
        return span
      }
    })
    return Effect.gen(function* () {
      const { store, invoke } = yield* harness({ decision: "require_approval" })
      const crashed = yield* invoke("migrate the database")
      if (crashed.status !== "pending") return yield* Effect.die("expected pending")
      yield* store.claimApproval({ tenantId: defaultTenantId, id: crashed.approvalId, decidedBy: "ann" })
      yield* TestClock.adjust("70 minutes")

      yield* runMaintenance(store, unusedBlobs).pipe(Effect.withTracer(tracer))

      expect(spans.map((span) => span.name)).toEqual(["Maintenance.run", "delivering"])
      expect(spans[0]?.attributes.get("interruptedApprovals")).toBe(1)
    }).pipe(Effect.provide(sandboxLayer([])))
  })
})

describe("approving with edited arguments", () => {
  it.effect("runs the edited call, checked against the tool's schema, and keeps both versions", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { store, dependencies, invoke } = yield* harness({ decision: "require_approval" })
      const pending = yield* invoke("rm -rf /")
      if (pending.status !== "pending") return yield* Effect.die("expected pending")
      const decision = { tenantId: defaultTenantId, id: pending.approvalId, decidedBy: "ann" }

      const refused = yield* Effect.flip(approveApproval(dependencies, { ...decision, arguments: { command: 42 } }))
      const { approval, outcome } = yield* approveApproval(dependencies, {
        ...decision,
        arguments: { command: "rm -rf ./build" }
      })

      expect(refused._tag === "InvalidInput" ? refused.issues?.map((issue) => issue.path) : refused._tag).toEqual([
        "command"
      ])
      expect(seen).toEqual([{ command: "rm -rf ./build" }])
      expect(outcome).toMatchObject({
        status: "succeeded",
        result: { exitCode: 0, ran: { command: "rm -rf ./build" } }
      })
      expect([approval.arguments, approval.editedArguments]).toEqual([
        { command: "rm -rf /" },
        { command: "rm -rf ./build" }
      ])
      expect((yield* auditOf(store)).filter(([outcome]) => outcome === "succeeded")).toEqual([
        ["succeeded", "approved", "approved by ann with edited arguments"]
      ])
      const collected = yield* invoke("rm -rf /")
      expect(collected.status).toBe("succeeded")
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })
})

describe("an idempotency key", () => {
  it.effect("answers a repeat with what the first call got, without running it again", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { invoke, store } = yield* harness()

      const first = yield* invoke("date", { key: "turn-7/call-1" })
      const repeat = yield* invoke("date", { key: "turn-7/call-1" })
      const other = yield* invoke("date", { key: "turn-7/call-2" })
      const reused = yield* invoke("rm -rf /", { key: "turn-7/call-1" })

      expect(repeat).toEqual(first)
      expect(other.status).toBe("succeeded")
      expect(seen).toHaveLength(2)
      expect(reused.status === "invalid" ? reused.error.message : reused.status).toContain("turn-7/call-1")
      expect((yield* auditOf(store)).filter(([outcome]) => outcome === "succeeded")).toHaveLength(2)
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("keeps two deliberate identical calls apart and answers each repeat from its own approval", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { invoke, dependencies, store } = yield* harness({ decision: "require_approval" })

      const first = yield* invoke("deploy", { key: "a" })
      const second = yield* invoke("deploy", { key: "b" })
      const unkeyed = yield* invoke("deploy")
      const waiting = yield* invoke("deploy", { key: "a" })
      if (first.status !== "pending" || second.status !== "pending" || unkeyed.status !== "pending") {
        return yield* Effect.die("expected pending")
      }
      expect(new Set([first.approvalId, second.approvalId, unkeyed.approvalId]).size).toBe(3)
      expect(waiting).toEqual(first)
      expect((yield* store.getApproval(defaultTenantId, first.approvalId))?.idempotencyKey).toBe("a")

      yield* approveApproval(dependencies, { tenantId: defaultTenantId, id: first.approvalId, decidedBy: "ann" })
      yield* denyApproval(store, { tenantId: defaultTenantId, id: second.approvalId, decidedBy: "ann" })
      const collected = yield* invoke("deploy", { key: "a" })
      const again = yield* invoke("deploy", { key: "a" })
      const refused = yield* invoke("deploy", { key: "b" })
      const unkeyedAgain = yield* invoke("deploy")

      expect(collected).toMatchObject({ status: "succeeded", result: { exitCode: 0, ran: { command: "deploy" } } })
      expect(again).toEqual(collected)
      expect(refused.status).toBe("denied")
      expect(unkeyedAgain).toEqual(unkeyed)
      expect(seen).toHaveLength(1)
      expect(
        (yield* auditOf(store)).filter(([, , message]) => String(message).startsWith("result of approval"))
      ).toHaveLength(1)
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })

  it.effect("does not run a call again whose first run was interrupted, and maintenance settles it", () => {
    const seen: Array<Json> = []
    return Effect.gen(function* () {
      const { invoke, store, profile } = yield* harness()
      // A gateway that stopped mid-call leaves the key claimed with no outcome.
      yield* store.claimInvocationKey({
        tenantId: defaultTenantId,
        profileId: profile.id,
        key: IdempotencyKey.make("crashed"),
        call: { alias, tool: runCommand, subject: null, arguments: { command: "migrate" } }
      })

      const retried = yield* invoke("migrate", { key: "crashed" })
      yield* TestClock.adjust("2 hours")
      const report = yield* runMaintenance(store, unusedBlobs)
      const afterSweep = yield* invoke("migrate", { key: "crashed" })

      expect(retried.status === "failed" ? retried.message : retried.status).toContain("not run again")
      expect(report.interruptedInvocations).toBe(1)
      expect(afterSweep.status === "failed" ? afterSweep.message : afterSweep.status).toContain("outcome unknown")
      expect(seen).toEqual([])
    }).pipe(Effect.provide(sandboxLayer(seen)))
  })
})
