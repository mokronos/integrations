import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { testServices } from "./fixtures.ts"
import { setup } from "./http-support.ts"

const DatabaseFile = Schema.Struct({ file: Schema.String })

const holdWriteLock = `
  import { Database } from "bun:sqlite"
  const [file, waiting] = process.argv.slice(-2)
  const database = new Database(file)
  database.run("BEGIN IMMEDIATE")
  database.run("UPDATE gateway_tenant SET name = name")
  console.log("held")
  while (await fetch(waiting, { signal: AbortSignal.timeout(200) }).then(() => true, () => false)) await Bun.sleep(5)
  database.run("COMMIT")
`

/**
 * Another process with the database's write lock. Waiting for a lock blocks the whole process, so it lets go once
 * this one stops answering.
 */
const otherWriter = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const [database] = yield* sql.unsafe("PRAGMA database_list")
  const { file } = Schema.decodeUnknownSync(DatabaseFile)(database)
  const alive = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })),
    (server) => Effect.promise(() => server.stop(true))
  )
  return yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const child = Bun.spawn([process.execPath, "-e", holdWriteLock, file, alive.url.href], { stdout: "pipe" })
      const { value } = await child.stdout.getReader().read()
      expect(new TextDecoder().decode(value)).toBe("held\n")
      return child
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL"))
  )
})

describe("a database another process writes to", () => {
  it.effect("waits for the other process to finish instead of failing the call", () =>
    Effect.gen(function* () {
      const { call, calls, sql } = yield* setup()
      const execute = call("POST", "/v1/execute", {
        body: { alias: "user___sebastian___gmail___work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      const writer = yield* otherWriter(sql)

      expect((yield* execute).body).toMatchObject({ status: "succeeded" })
      expect(yield* Effect.promise(() => writer.exited)).toBe(0)
      expect((yield* execute).body).toMatchObject({ status: "succeeded" })
      expect(calls).toHaveLength(2)
    }).pipe(Effect.provide(testServices))
  )
})
