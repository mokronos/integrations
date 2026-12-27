import { randomBytes } from "node:crypto"
import path from "node:path"
import { Clock, Context, Effect, FileSystem, Layer, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { temporaryDirectory, testServices } from "@integragents/contracts/test-fixtures"
import {
  Alias,
  createEncryption,
  defaultTenantId,
  GatewayStoreService,
  libsqlLayer,
  newApprovalId,
  sqlOAuthSessionStore,
  ToolName,
  unattributedOrigin
} from "../src/index.ts"
import type { CreateApprovalInput, GatewayStore, ProfileId } from "../src/index.ts"

export { temporaryDirectory, testServices } from "@integragents/contracts/test-fixtures"

export const testEncryption = createEncryption(randomBytes(32))

/** A SQLite file in the directory, closed when the test's scope ends. */
export const openDatabase = (directory: string): Effect.Effect<SqlClient.SqlClient, never, Scope.Scope> =>
  Effect.map(Layer.build(libsqlLayer(path.join(directory, "gateway.sqlite"))), (context) =>
    Context.get(context, SqlClient.SqlClient)
  )

export const openStore = (directory: string): Effect.Effect<GatewayStore, never, Scope.Scope> =>
  Effect.flatMap(openDatabase(directory), storeOn)

/** A store on a database already open, as a host reopening its own tables. */
export const storeOn = (sql: SqlClient.SqlClient): Effect.Effect<GatewayStore> =>
  GatewayStoreService.pipe(
    Effect.provide(GatewayStoreService.layer({ encryption: testEncryption })),
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orDie
  )

/** A store on its own database, closed when the test's scope ends. */
export const gatewayStore = (
  prefix = "gateway-"
): Effect.Effect<GatewayStore, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.flatMap(temporaryDirectory(prefix), openStore)

/** Where OAuth sessions are kept, in a database of its own. */
export const oauthSessionStore = Effect.gen(function* () {
  const sql = yield* openDatabase(yield* temporaryDirectory("gateway-oauth-"))
  yield* storeOn(sql)
  return sqlOAuthSessionStore(sql)
}).pipe(Effect.provide(testServices))

/** A held call, waiting for a day unless the test says otherwise. */
export const freezeCall = Effect.fnUntraced(function* (
  store: GatewayStore,
  profileId: ProfileId,
  overrides: Partial<CreateApprovalInput> = {}
) {
  return yield* store.createApproval({
    id: yield* newApprovalId,
    tenantId: defaultTenantId,
    profileId,
    caller: unattributedOrigin.caller,
    alias: Alias.make("mail"),
    tool: ToolName.make("sendEmail"),
    arguments: {},
    groupWindowMinutes: 0,
    expiresAt: new Date((yield* Clock.currentTimeMillis) + 86_400_000),
    ...overrides
  })
})
