import { Effect, Option } from "effect"
import {
  ApiKeyId,
  ConnectionName,
  IntegrationSlug,
  ProfileId,
  sameConnectionRef,
  SubjectId,
  ToolName,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { ConnectionRef, ProfileCapability } from "@integragents/contracts"
import { Argument, Command, Flag } from "effect/cli"
import { jsonOutput, page, withNext, writeStdoutLine } from "../output.ts"
import { controlPlaneTask } from "../control-plane.ts"
import type { ControlPlane } from "../control-plane.ts"
import { limitFlag, listing, offsetFlag, sortedBy, verboseFlag, window } from "./listing.ts"

export const profilesCommand = Command.make(
  "profiles",
  { limit: limitFlag(), offset: offsetFlag(), verbose: verboseFlag() },
  ({ limit, offset, verbose }) =>
    controlPlaneTask((api) => api.administrative.listProfiles()).pipe(
      Effect.flatMap(({ profiles }) => {
        const all = sortedBy(profiles, ({ profile }) => profile.name)
        return listing(page(all, window(limit, offset)), {
          key: "profiles",
          verbose,
          next: "ii profile-tools <profile-id>",
          row: (entry) => entry
        })
      })
    )
).pipe(Command.withDescription("List profiles with their tool, key, and connected-app counts"))

export const profileCommand = Command.make(
  "profile",
  {
    name: Argument.String("name"),
    copyFrom: Flag.String("copy-from").pipe(
      Flag.withSchema(ProfileId),
      Flag.optional,
      Flag.withDescription("Start as an independent copy of this profile's tools and settings")
    ),
    includeNewTools: Flag.Boolean("include-new-tools").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Enable the tools of services connected later, with their default decision")
    ),
    provision: Flag.Boolean("provision").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Allow this profile to discover and connect integrations")
    ),
    administer: Flag.Boolean("administer").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Allow this profile to administer profiles, keys, approvals, and audit")
    ),
    approvalExpiry: Flag.String("approval-expiry").pipe(
      Flag.filter(
        (value) => value === "never" || /^[1-9][0-9]*$/.test(value),
        (value) => `--approval-expiry takes a whole number of minutes or never, not ${value}`
      ),
      Flag.optional,
      Flag.withDescription("Minutes a call waits for a decision before it expires, or never (default 1440)")
    ),
    subjects: Flag.String("subject").pipe(
      Flag.withSchema(SubjectId),
      Flag.atLeast(0),
      Flag.withDescription("Only act for this subject; repeat for several (default: anyone)")
    )
  },
  ({ name, copyFrom, includeNewTools, provision, administer, approvalExpiry, subjects }) => {
    const capabilities: ReadonlyArray<ProfileCapability> = [
      ...(provision ? (["provision_connections"] as const) : []),
      ...(administer ? (["administer_gateway"] as const) : [])
    ]
    const payload = {
      name,
      ...whenPresent("copyFrom", Option.getOrUndefined(copyFrom)),
      ...whenPresent("includeNewTools", includeNewTools || undefined),
      ...whenPresent("capabilities", capabilities.length === 0 ? undefined : capabilities),
      ...whenPresentMap("approvalExpiryMinutes", Option.getOrUndefined(approvalExpiry), (value) =>
        value === "never" ? null : Number(value)
      ),
      ...whenPresent("subjects", subjects.length === 0 ? undefined : subjects)
    }
    return controlPlaneTask((api) => api.administrative.createProfile({ payload })).pipe(
      Effect.flatMap((created) =>
        writeStdoutLine(jsonOutput(withNext(created, `ii profile-tool ${created.id} <integration> <tool> ask`), false))
      )
    )
  }
).pipe(Command.withDescription("Create a profile: empty, or copied from another with --copy-from"))

export const profileToolsCommand = Command.make(
  "profile-tools",
  {
    profileId: Argument.String("profile-id").pipe(Argument.withSchema(ProfileId)),
    limit: limitFlag(),
    offset: offsetFlag(),
    verbose: verboseFlag()
  },
  ({ profileId, limit, offset, verbose }) =>
    controlPlaneTask((api) =>
      api.administrative.profileTools({ params: { id: profileId }, query: { schemas: false } })
    ).pipe(
      Effect.flatMap(({ tools }) => {
        const all = sortedBy(tools, ({ alias, tool }) => `${alias}.${tool}`)
        return listing(page(all, window(limit, offset)), {
          key: "tools",
          verbose,
          next: `ii profile-tool ${profileId} <integration> <tool> off|ask|allow`,
          row: (tool) => tool
        })
      })
    )
).pipe(Command.withDescription("List the tools a profile enables and whether each asks first"))

const targetConnections = Effect.fn("Cli.targetConnections")(function* (
  api: ControlPlane,
  integration: IntegrationSlug,
  requested: Option.Option<ConnectionName>
) {
  const target = (name: ConnectionName): ConnectionRef => ({ owner: "org", integration, name })
  if (Option.isSome(requested)) return [target(requested.value)]
  const { connections } = yield* api.provisioning.listConnections()
  const listed = connections
    .filter((connection) => connection.integration === integration && connection.owner === "org")
    .map(({ name }) => target(name))
  return listed.length === 0 ? [target(ConnectionName.make("default"))] : listed
})

export const profileToolCommand = Command.make(
  "profile-tool",
  {
    profileId: Argument.String("profile-id").pipe(Argument.withSchema(ProfileId)),
    integration: Argument.String("integration").pipe(Argument.withSchema(IntegrationSlug)),
    tool: Argument.String("tool").pipe(Argument.withSchema(ToolName)),
    setting: Argument.Literals("setting", ["off", "ask", "allow"]).pipe(
      Argument.withDescription("off: not callable; ask: each call waits for approval; allow: runs without asking")
    ),
    connection: Flag.String("connection").pipe(
      Flag.withSchema(ConnectionName),
      Flag.optional,
      Flag.withDescription("Set the tool on one connection only (default: every org connection of the integration)")
    )
  },
  ({ profileId, connection, integration, setting, tool }) =>
    controlPlaneTask((api) =>
      Effect.gen(function* () {
        const params = { id: profileId }
        const current = yield* api.administrative.profileTools({ params, query: { schemas: false } })
        const targets = yield* targetConnections(api, integration, connection)
        const kept = current.tools
          .filter(
            (entry) => entry.tool !== tool || !targets.some((target) => sameConnectionRef(target, entry.connection))
          )
          .map((entry) => ({ connection: entry.connection, tool: ToolName.make(entry.tool), decision: entry.decision }))
        const decision = setting === "allow" ? "allow" : "require_approval"
        return yield* api.administrative.replaceProfileTools({
          params,
          payload: {
            tools:
              setting === "off"
                ? kept
                : [...kept, ...targets.map((target) => ({ connection: target, tool, decision }) as const)]
          }
        })
      })
    ).pipe(Effect.flatMap((result) => writeStdoutLine(jsonOutput(result, false))))
).pipe(Command.withDescription("Turn one tool off, or on with ask or allow, in a profile"))

export const keyCommand = Command.make(
  "key",
  {
    profileId: Argument.String("profile-id").pipe(Argument.withSchema(ProfileId)),
    name: Argument.String("name").pipe(
      Argument.withDescription('The app that will use the key, such as "Claude Code". Calls are attributed to it')
    ),
    subject: Flag.String("subject").pipe(
      Flag.withSchema(SubjectId),
      Flag.optional,
      Flag.withDescription("The one person the key acts for; its delegated tools reach only their connections")
    )
  },
  ({ name, profileId, subject }) =>
    controlPlaneTask((api) =>
      api.administrative.issueKey({
        params: { id: profileId },
        payload: { name, ...whenPresent("subject", Option.getOrUndefined(subject)) }
      })
    ).pipe(Effect.flatMap((issued) => writeStdoutLine(jsonOutput(issued, false))))
).pipe(Command.withDescription("Issue an API key for one app of a profile. Shown once"))

export const keysCommand = Command.make(
  "keys",
  {
    profileId: Argument.String("profile-id").pipe(Argument.withSchema(ProfileId)),
    limit: limitFlag(),
    offset: offsetFlag(),
    verbose: verboseFlag()
  },
  ({ profileId, limit, offset, verbose }) =>
    controlPlaneTask((api) => api.administrative.listKeys({ params: { id: profileId } })).pipe(
      Effect.flatMap(({ keys }) => {
        const all = sortedBy(keys, (key) => key.createdAt.toISOString())
        return listing(page(all, window(limit, offset)), {
          key: "keys",
          verbose,
          next: "ii revoke key <key-id>",
          row: (key) => key
        })
      })
    )
).pipe(Command.withDescription("List a profile's API keys. Secrets are never shown again"))

export const revokeCommand = Command.make(
  "revoke",
  {
    kind: Argument.Literals("kind", ["profile", "key"]).pipe(Argument.withDescription("What to revoke")),
    id: Argument.String("id")
  },
  ({ kind, id }) =>
    controlPlaneTask(({ administrative }) =>
      Effect.gen(function* () {
        return kind === "profile"
          ? yield* administrative.revokeProfile({ params: { id: ProfileId.make(id) } })
          : yield* administrative.revokeKey({ params: { id: ApiKeyId.make(id) } })
      })
    ).pipe(Effect.flatMap((result) => writeStdoutLine(jsonOutput({ kind, id, ...result }, false))))
).pipe(Command.withDescription("Revoke a profile or one API key. Revoked rows stay as history"))
