import { insertStatements } from "@integragents/integrations"
import { Effect, Schema, SchemaTransformation } from "effect"
import {
  ApiKey,
  Profile,
  ProfileCapability,
  ProfileId,
  ProfileSubjects,
  SubjectId,
  ToolDecision,
  ToolName,
  defaultApprovalExpiryMinutes,
  defaultApprovalGroupWindowMinutes,
  defaultApprovalMethod,
  defaultLocalSubjectId
} from "../domain.ts"
import type {
  ApiKeyHash,
  ApiKeyId,
  ApprovalDestinationId,
  ApprovalExpiryMinutes,
  ApprovalGroupWindowMinutes,
  ApprovalMethod,
  TenantId,
  ConnectionRef,
  ProfileTool,
  ProfileToolInput
} from "../domain.ts"
import { ConnectionColumns, connectionArgs, connectionOf, Millis, NullableMillis } from "./columns.ts"
import { now, operation, stored } from "./sql.ts"
import type { GatewayStoreError, Statement, StoreQueries } from "./sql.ts"

export interface CreateProfileInput {
  readonly tenantId: TenantId
  readonly id: ProfileId
  readonly name: string
  readonly capabilities: ReadonlyArray<ProfileCapability>
  readonly approvalMethod?: ApprovalMethod
  readonly approvalGroupWindowMinutes?: ApprovalGroupWindowMinutes
  readonly includeNewTools?: boolean
  /** A day when absent; null lets calls wait until someone decides. */
  readonly approvalExpiryMinutes?: ApprovalExpiryMinutes | null | undefined
  readonly subjects?: ProfileSubjects
  readonly tools: ReadonlyArray<ProfileToolInput>
  readonly destinationIds?: ReadonlyArray<ApprovalDestinationId>
}

export interface ProfileSettings {
  readonly capabilities: ReadonlyArray<ProfileCapability>
  readonly approvalMethod: ApprovalMethod
  readonly approvalGroupWindowMinutes: ApprovalGroupWindowMinutes
  readonly includeNewTools: boolean
  readonly approvalExpiryMinutes: ApprovalExpiryMinutes | null
  readonly subjects: ProfileSubjects
}

export interface ProfileCounts {
  readonly profileId: ProfileId
  readonly tools: number
  /** The tools whose calls wait for a human. */
  readonly approvalTools: number
  /** The keys that are not revoked. */
  readonly keys: number
}

export interface GatewayOverviewCounts {
  readonly profiles: number
  readonly profileTools: number
  readonly keys: number
  readonly pendingApprovals: number
}

/** Profiles, the tools each one enables, and the API keys its apps connect with. */
export interface ProfileStore {
  createProfile(input: CreateProfileInput): Effect.Effect<Profile, GatewayStoreError>
  listProfiles(tenantId: TenantId): Effect.Effect<ReadonlyArray<Profile>, GatewayStoreError>
  /** What each profile holds, revoked ones included. */
  profileCounts(tenantId: TenantId): Effect.Effect<ReadonlyArray<ProfileCounts>, GatewayStoreError>
  overviewCounts(tenantId: TenantId): Effect.Effect<GatewayOverviewCounts, GatewayStoreError>
  findProfileById(tenantId: TenantId, id: ProfileId): Effect.Effect<Profile | undefined, GatewayStoreError>
  findProfileByName(tenantId: TenantId, name: string): Effect.Effect<Profile | undefined, GatewayStoreError>
  updateProfileSettings(
    tenantId: TenantId,
    id: ProfileId,
    settings: ProfileSettings
  ): Effect.Effect<Profile, GatewayStoreError>
  renameProfile(tenantId: TenantId, id: ProfileId, name: string): Effect.Effect<Profile, GatewayStoreError>
  revokeProfile(tenantId: TenantId, id: ProfileId): Effect.Effect<void, GatewayStoreError>
  /** The profile's tools; only those called `tool` when it is given. */
  listProfileTools(id: ProfileId, tool?: ToolName): Effect.Effect<ReadonlyArray<ProfileTool>, GatewayStoreError>
  /** Tools a live profile has not decided about join it; how many did. */
  addProfileTools(id: ProfileId, tools: ReadonlyArray<ProfileToolInput>): Effect.Effect<number, GatewayStoreError>
  /** Keeps those of these tools the profile does not hold from ever joining it on their own. */
  declineProfileTools(
    id: ProfileId,
    tools: ReadonlyArray<Pick<ProfileToolInput, "connection" | "tool">>
  ): Effect.Effect<void, GatewayStoreError>
  /** Gives the profile exactly these tools. Those it held before and are left out count as decided against. */
  replaceProfileTools(
    id: ProfileId,
    tools: ReadonlyArray<ProfileToolInput>
  ): Effect.Effect<ReadonlyArray<ProfileTool>, GatewayStoreError>
  /** Every connection some profile that is not revoked has decided about a tool of, each once. */
  listProfileConnections(tenantId: TenantId): Effect.Effect<ReadonlyArray<ConnectionRef>, GatewayStoreError>
  /** The connections the profile has a tool on, each once, in the order its tools name them. */
  listHeldConnections(id: ProfileId): Effect.Effect<ReadonlyArray<ConnectionRef>, GatewayStoreError>
  /**
   * Takes the tools that name exactly this connection out of every profile that is not revoked; how many went.
   * A person's connection leaving keeps the template.
   */
  removeProfileConnection(tenantId: TenantId, connection: ConnectionRef): Effect.Effect<number, GatewayStoreError>

  addApiKey(input: {
    readonly id: ApiKeyId
    readonly profileId: ProfileId
    readonly name: string
    readonly hash: ApiKeyHash
    readonly subjectId?: SubjectId
  }): Effect.Effect<void, GatewayStoreError>
  listApiKeys(profileId: ProfileId): Effect.Effect<ReadonlyArray<ApiKey>, GatewayStoreError>
  findApiKeyByHash(
    hash: ApiKeyHash
  ): Effect.Effect<{ readonly key: ApiKey; readonly profile: Profile } | undefined, GatewayStoreError>
  touchApiKey(id: ApiKeyId): Effect.Effect<void, GatewayStoreError>
  /** False when the tenant has no such key. */
  revokeApiKey(tenantId: TenantId, id: ApiKeyId): Effect.Effect<boolean, GatewayStoreError>
}

const SubjectsColumn = Schema.NullOr(Schema.fromJsonString(Schema.Array(SubjectId))).pipe(
  Schema.decodeTo(
    Schema.toType(ProfileSubjects),
    SchemaTransformation.transform({
      decode: (subjects) => subjects ?? "any",
      encode: (subjects) => (subjects === "any" ? null : subjects)
    })
  )
)

const subjectsColumn = Schema.encodeSync(SubjectsColumn)

export const ProfileRow = Schema.Struct({
  ...Profile.fields,
  capabilities: Schema.fromJsonString(Schema.Array(ProfileCapability)),
  includeNewTools: Schema.BooleanFromBit,
  subjects: SubjectsColumn,
  createdAt: Millis,
  revokedAt: NullableMillis
}).pipe(
  Schema.encodeKeys({
    tenantId: "tenant_id",
    approvalMethod: "approval_method",
    approvalGroupWindowMinutes: "approval_group_window_minutes",
    includeNewTools: "include_new_tools",
    approvalExpiryMinutes: "approval_expiry_minutes",
    createdAt: "created_at",
    revokedAt: "revoked_at"
  })
)

const ProfileToolRow = Schema.Struct({
  profile_id: ProfileId,
  ...ConnectionColumns,
  tool: ToolName,
  decision: ToolDecision
})

const ProfileConnectionRow = Schema.Struct(ConnectionColumns)

const toProfileTool = (row: typeof ProfileToolRow.Type): ProfileTool => ({
  profileId: row.profile_id,
  connection: connectionOf(row),
  tool: row.tool,
  decision: row.decision
})

const ApiKeyRow = Schema.Struct({
  ...ApiKey.fields,
  createdAt: Millis,
  lastUsedAt: NullableMillis,
  revokedAt: NullableMillis
}).pipe(
  Schema.encodeKeys({
    profileId: "profile_id",
    subjectId: "subject_id",
    createdAt: "created_at",
    lastUsedAt: "last_used_at",
    revokedAt: "revoked_at"
  })
)

const ProfileCountsRow = Schema.Struct({
  profileId: ProfileId,
  tools: Schema.Number,
  approvalTools: Schema.Number,
  keys: Schema.Number
}).pipe(Schema.encodeKeys({ profileId: "profile_id", approvalTools: "approval_tools" }))

const OverviewRow = Schema.Struct({
  profiles: Schema.Number,
  profileTools: Schema.Number,
  keys: Schema.Number,
  pendingApprovals: Schema.Number
}).pipe(Schema.encodeKeys({ profileTools: "profile_tools", pendingApprovals: "pending_approvals" }))

/** A profile a row elsewhere points at, which the foreign key promises is there. */
export const requireProfile = (db: StoreQueries, id: ProfileId) =>
  stored(db.one(ProfileRow, "SELECT * FROM gateway_profile WHERE id = ?", [id]), `profile ${id}`)

const profileToolStatements = (id: ProfileId, tools: ReadonlyArray<ProfileToolInput>): ReadonlyArray<Statement> =>
  insertStatements(
    "gateway_profile_tool (profile_id, owner, subject, integration, connection_name, tool, decision)",
    tools.map((tool) => [id, ...connectionArgs(tool.connection), tool.tool, tool.decision])
  ).map(({ sql, params }) => ({ sql, args: params }))

export const profileStore = (db: StoreQueries): ProfileStore => {
  const listProfileTools = (id: ProfileId, tool?: ToolName) =>
    Effect.map(
      db.all(
        ProfileToolRow,
        `SELECT * FROM gateway_profile_tool WHERE profile_id = ?${tool === undefined ? "" : " AND tool = ?"}
          ORDER BY integration, connection_name, tool`,
        tool === undefined ? [id] : [id, tool]
      ),
      (rows) => rows.map(toProfileTool)
    )

  return {
    createProfile: (input) =>
      operation(
        "createProfile",
        Effect.gen(function* () {
          yield* db.batch([
            {
              sql: `INSERT INTO gateway_profile
                  (id, tenant_id, name, capabilities, approval_method, approval_group_window_minutes,
                   include_new_tools, approval_expiry_minutes, subjects, created_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
              args: [
                input.id,
                input.tenantId,
                input.name,
                JSON.stringify(input.capabilities),
                input.approvalMethod ?? defaultApprovalMethod,
                input.approvalGroupWindowMinutes ?? defaultApprovalGroupWindowMinutes,
                input.includeNewTools === true ? 1 : 0,
                input.approvalExpiryMinutes === undefined ? defaultApprovalExpiryMinutes : input.approvalExpiryMinutes,
                subjectsColumn(input.subjects ?? "any"),
                yield* now
              ]
            },
            ...profileToolStatements(input.id, input.tools),
            ...(input.destinationIds ?? []).map((destinationId) => ({
              sql: `INSERT INTO gateway_profile_approval_destination (profile_id, destination_id)
                SELECT ?, id FROM gateway_approval_destination WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL`,
              args: [input.id, input.tenantId, destinationId]
            }))
          ])
          return yield* requireProfile(db, input.id)
        })
      ),

    listProfiles: (tenantId) =>
      operation(
        "listProfiles",
        db.all(ProfileRow, "SELECT * FROM gateway_profile WHERE tenant_id = ? ORDER BY created_at", [tenantId])
      ),

    profileCounts: (tenantId) =>
      operation(
        "profileCounts",
        db.all(
          ProfileCountsRow,
          `SELECT profile.id AS profile_id,
             (SELECT COUNT(*) FROM gateway_profile_tool AS tool
               WHERE tool.profile_id = profile.id) AS tools,
             (SELECT COUNT(*) FROM gateway_profile_tool AS tool
               WHERE tool.profile_id = profile.id AND tool.decision = 'require_approval') AS approval_tools,
             (SELECT COUNT(*) FROM gateway_api_key AS api_key
               WHERE api_key.profile_id = profile.id AND api_key.revoked_at IS NULL) AS keys
            FROM gateway_profile AS profile WHERE profile.tenant_id = ?`,
          [tenantId]
        )
      ),

    overviewCounts: (tenantId) =>
      operation(
        "overviewCounts",
        Effect.gen(function* () {
          return yield* stored(
            db.one(
              OverviewRow,
              `SELECT
             (SELECT COUNT(*) FROM gateway_profile
               WHERE tenant_id = ? AND revoked_at IS NULL) AS profiles,
             (SELECT COUNT(*) FROM gateway_profile_tool AS tool
               JOIN gateway_profile AS profile ON profile.id = tool.profile_id
               WHERE profile.tenant_id = ? AND profile.revoked_at IS NULL) AS profile_tools,
             (SELECT COUNT(*) FROM gateway_api_key AS api_key
               JOIN gateway_profile AS profile ON profile.id = api_key.profile_id
               WHERE profile.tenant_id = ? AND profile.revoked_at IS NULL
                 AND api_key.revoked_at IS NULL) AS keys,
             (SELECT COUNT(*) FROM gateway_pending_approval
               WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?) AS pending_approvals`,
              [tenantId, tenantId, tenantId, tenantId, yield* now]
            ),
            "overview counts"
          )
        })
      ),

    findProfileById: (tenantId, id) =>
      operation(
        "findProfileById",
        db.one(ProfileRow, "SELECT * FROM gateway_profile WHERE tenant_id = ? AND id = ?", [tenantId, id])
      ),

    findProfileByName: (tenantId, name) =>
      operation(
        "findProfileByName",
        db.one(ProfileRow, "SELECT * FROM gateway_profile WHERE tenant_id = ? AND name = ?", [tenantId, name])
      ),

    updateProfileSettings: (tenantId, id, settings) =>
      operation(
        "updateProfileSettings",
        Effect.gen(function* () {
          yield* db.run(
            `UPDATE gateway_profile
            SET capabilities = ?, approval_method = ?, approval_group_window_minutes = ?,
                include_new_tools = ?, approval_expiry_minutes = ?, subjects = ?
          WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL`,
            [
              JSON.stringify(settings.capabilities),
              settings.approvalMethod,
              settings.approvalGroupWindowMinutes,
              settings.includeNewTools ? 1 : 0,
              settings.approvalExpiryMinutes,
              subjectsColumn(settings.subjects),
              tenantId,
              id
            ]
          )
          return yield* requireProfile(db, id)
        })
      ),

    renameProfile: (tenantId, id, name) =>
      operation(
        "renameProfile",
        Effect.gen(function* () {
          yield* db.run("UPDATE gateway_profile SET name = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL", [
            name,
            tenantId,
            id
          ])
          return yield* requireProfile(db, id)
        })
      ),

    revokeProfile: (tenantId, id) =>
      operation(
        "revokeProfile",
        Effect.gen(function* () {
          yield* db.run(
            "UPDATE gateway_profile SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL",
            [yield* now, tenantId, id]
          )
        })
      ),

    listProfileTools: (id, tool) => operation("listProfileTools", listProfileTools(id, tool)),

    addProfileTools: (id, tools) =>
      operation(
        "addProfileTools",
        db.changed(
          `INSERT INTO gateway_profile_tool
             (profile_id, owner, subject, integration, connection_name, tool, decision)
           SELECT profile.id, added.value ->> 0, added.value ->> 1, added.value ->> 2, added.value ->> 3,
                  added.value ->> 4, added.value ->> 5
             FROM gateway_profile AS profile, json_each(?) AS added
            WHERE profile.id = ? AND profile.revoked_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM gateway_profile_declined_tool AS declined
                 WHERE declined.profile_id = profile.id
                   AND declined.owner = added.value ->> 0 AND declined.subject IS added.value ->> 1
                   AND declined.integration = added.value ->> 2 AND declined.connection_name = added.value ->> 3
                   AND declined.tool = added.value ->> 4)
           ON CONFLICT DO NOTHING
           RETURNING tool`,
          [JSON.stringify(tools.map((tool) => [...connectionArgs(tool.connection), tool.tool, tool.decision])), id]
        )
      ),

    declineProfileTools: (id, tools) =>
      operation(
        "declineProfileTools",
        db.run(
          `INSERT INTO gateway_profile_declined_tool
             (profile_id, owner, subject, integration, connection_name, tool)
           SELECT ?, known.value ->> 0, known.value ->> 1, known.value ->> 2, known.value ->> 3, known.value ->> 4
             FROM json_each(?) AS known
            WHERE NOT EXISTS (
              SELECT 1 FROM gateway_profile_tool AS held
               WHERE held.profile_id = ?
                 AND held.owner = known.value ->> 0 AND held.subject IS known.value ->> 1
                 AND held.integration = known.value ->> 2 AND held.connection_name = known.value ->> 3
                 AND held.tool = known.value ->> 4)
           ON CONFLICT DO NOTHING`,
          [id, JSON.stringify(tools.map(({ connection, tool }) => [...connectionArgs(connection), tool])), id]
        )
      ),

    replaceProfileTools: (id, tools) =>
      operation(
        "replaceProfileTools",
        Effect.gen(function* () {
          yield* db.batch([
            {
              sql: `INSERT INTO gateway_profile_declined_tool
                      (profile_id, owner, subject, integration, connection_name, tool)
                    SELECT profile_id, owner, subject, integration, connection_name, tool
                      FROM gateway_profile_tool WHERE profile_id = ?
                    ON CONFLICT DO NOTHING`,
              args: [id]
            },
            { sql: "DELETE FROM gateway_profile_tool WHERE profile_id = ?", args: [id] },
            ...profileToolStatements(id, tools),
            {
              sql: `DELETE FROM gateway_profile_declined_tool
                     WHERE profile_id = ? AND EXISTS (
                       SELECT 1 FROM gateway_profile_tool AS held
                        WHERE held.profile_id = gateway_profile_declined_tool.profile_id
                          AND held.owner = gateway_profile_declined_tool.owner
                          AND held.subject IS gateway_profile_declined_tool.subject
                          AND held.integration = gateway_profile_declined_tool.integration
                          AND held.connection_name = gateway_profile_declined_tool.connection_name
                          AND held.tool = gateway_profile_declined_tool.tool)`,
              args: [id]
            }
          ])
          return yield* listProfileTools(id)
        })
      ),

    listProfileConnections: (tenantId) =>
      operation(
        "listProfileConnections",
        Effect.map(
          db.all(
            ProfileConnectionRow,
            `WITH live AS (SELECT id FROM gateway_profile WHERE tenant_id = ? AND revoked_at IS NULL)
             SELECT owner, subject, integration, connection_name FROM gateway_profile_tool
              WHERE profile_id IN (SELECT id FROM live)
              UNION
             SELECT owner, subject, integration, connection_name FROM gateway_profile_declined_tool
              WHERE profile_id IN (SELECT id FROM live)`,
            [tenantId]
          ),
          (rows) => rows.map(connectionOf)
        )
      ),

    listHeldConnections: (id) =>
      operation(
        "listHeldConnections",
        Effect.map(
          db.all(
            ProfileConnectionRow,
            `SELECT owner, subject, integration, connection_name FROM gateway_profile_tool
              WHERE profile_id = ?
              GROUP BY owner, subject, integration, connection_name
              ORDER BY integration, connection_name, MIN(tool)`,
            [id]
          ),
          (rows) => rows.map(connectionOf)
        )
      ),

    removeProfileConnection: (tenantId, connection) =>
      operation(
        "removeProfileConnection",
        Effect.gen(function* () {
          const named = `owner = ? AND subject IS ? AND integration = ? AND connection_name = ?
              AND profile_id IN (SELECT id FROM gateway_profile WHERE tenant_id = ? AND revoked_at IS NULL)`
          const args = [...connectionArgs(connection), tenantId]
          yield* db.run(`DELETE FROM gateway_profile_declined_tool WHERE ${named}`, args)
          return yield* db.changed(`DELETE FROM gateway_profile_tool WHERE ${named} RETURNING profile_id`, args)
        })
      ),

    addApiKey: (input) =>
      operation(
        "addApiKey",
        Effect.gen(function* () {
          if (input.subjectId === defaultLocalSubjectId) {
            yield* db.run(
              `INSERT INTO gateway_subject (id, tenant_id, created_at)
               SELECT ?, tenant_id, ? FROM gateway_profile WHERE id = ?
               ON CONFLICT (id) DO NOTHING`,
              [defaultLocalSubjectId, yield* now, input.profileId]
            )
          }
          yield* db.run(
            `INSERT INTO gateway_api_key (id, profile_id, name, hash, subject_id, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
            [input.id, input.profileId, input.name, input.hash, input.subjectId ?? null, yield* now]
          )
        })
      ),

    listApiKeys: (profileId) =>
      operation(
        "listApiKeys",
        db.all(ApiKeyRow, "SELECT * FROM gateway_api_key WHERE profile_id = ? ORDER BY created_at", [profileId])
      ),

    findApiKeyByHash: (hash) =>
      operation(
        "findApiKeyByHash",
        Effect.gen(function* () {
          const key = yield* db.one(ApiKeyRow, "SELECT * FROM gateway_api_key WHERE hash = ?", [hash])
          if (key === undefined) return undefined
          return { key, profile: yield* requireProfile(db, key.profileId) }
        })
      ),

    touchApiKey: (id) =>
      operation(
        "touchApiKey",
        Effect.gen(function* () {
          yield* db.run("UPDATE gateway_api_key SET last_used_at = ? WHERE id = ?", [yield* now, id])
        })
      ),

    revokeApiKey: (tenantId, id) =>
      operation(
        "revokeApiKey",
        Effect.gen(function* () {
          const found = yield* db.changed(
            `UPDATE gateway_api_key SET revoked_at = COALESCE(revoked_at, ?)
              WHERE id = ? AND profile_id IN (SELECT id FROM gateway_profile WHERE tenant_id = ?)
              RETURNING id`,
            [yield* now, id, tenantId]
          )
          return found > 0
        })
      )
  }
}
