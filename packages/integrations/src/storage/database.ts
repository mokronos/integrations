import { Array as Arr, Context, Effect, Layer, Predicate, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql"
import { StorageError } from "../errors.ts"

export const SqlValue = Schema.Union([Schema.String, Schema.Number, Schema.Null])
export type SqlValue = typeof SqlValue.Type

export const SqlRow = Schema.Record(Schema.String, SqlValue)
export type SqlRow = typeof SqlRow.Type

export interface SqlStatement {
  readonly sql: string
  readonly params?: ReadonlyArray<SqlValue>
}

export class Database extends Context.Service<
  Database,
  {
    readonly query: (statement: SqlStatement) => Effect.Effect<ReadonlyArray<SqlRow>, StorageError>
    readonly batch: (statements: ReadonlyArray<SqlStatement>) => Effect.Effect<void, StorageError>
  }
>()("@integragents/integrations/Database") {
  /** The catalog's tables on whatever `SqlClient` the host provides. */
  static readonly layer: Layer.Layer<Database, never, SqlClient.SqlClient> = Layer.effect(
    Database,
    Effect.map(SqlClient.SqlClient, sqlDatabase)
  )
}

/** What a driver may answer a column with. */
type Cell = SqlValue | bigint | boolean | Uint8Array

const cell = (value: Cell): SqlValue => {
  if (Predicate.isString(value) || Predicate.isNumber(value)) return value
  if (Predicate.isBigInt(value)) return Number(value)
  if (Predicate.isBoolean(value)) return value ? 1 : 0
  if (Predicate.isNull(value)) return null
  return new TextDecoder().decode(value)
}

const rowOf = (row: Readonly<Record<string, Cell>>): SqlRow => {
  const read: Record<string, SqlValue> = {}
  for (const column in row) read[column] = cell(row[column] ?? null)
  return read
}

/** A statement with fewer values than the 999 parameters older SQLite builds take. */
const valuesPerStatement = 900

/** One INSERT per `valuesPerStatement` values: rows written together cost a fraction of one statement each. */
export const insertStatements = (
  insertInto: string,
  rows: ReadonlyArray<ReadonlyArray<SqlValue>>
): ReadonlyArray<SqlStatement> => {
  const width = rows[0]?.length ?? 1
  const row = `(${Arr.replicate("?", width).join(", ")})`
  return Arr.chunksOf(rows, Math.max(1, Math.floor(valuesPerStatement / width))).map((chunk) => ({
    sql: `INSERT INTO ${insertInto} VALUES ${chunk.map(() => row).join(", ")}`,
    params: chunk.flat()
  }))
}

const firstLine = (sql: string): string => sql.trim().split("\n")[0] ?? sql

const storageFailure =
  (sql: string) =>
  (cause: SqlError.SqlError): StorageError =>
    new StorageError({ message: `Statement failed: ${firstLine(sql)} (${cause.message})`, cause })

function sqlDatabase(sql: SqlClient.SqlClient): Database["Service"] {
  const query = Effect.fn("Database.query")((statement: SqlStatement) =>
    sql.unsafe<Readonly<Record<string, Cell>>>(statement.sql, [...(statement.params ?? [])]).pipe(
      Effect.map((rows) => rows.map(rowOf)),
      Effect.mapError(storageFailure(statement.sql))
    )
  )

  const batch = Effect.fn("Database.batch")((statements: ReadonlyArray<SqlStatement>) =>
    sql
      .withTransaction(Effect.forEach(statements, query, { discard: true }))
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof StorageError ? cause : storageFailure(statements[0]?.sql ?? "batch")(cause)
        )
      )
  )

  return { query, batch }
}
