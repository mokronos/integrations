import { Effect, Schema } from "effect"
import { UnknownField } from "./domain.ts"

export const Row = Schema.Record(Schema.String, Schema.Json)
export type Row = typeof Row.Type

const toRow = Schema.decodeUnknownSync(Row)

export type RowSchema = Schema.Struct<Schema.Struct.Fields> & { readonly EncodingServices: never }

export const fieldsOf = (schema: RowSchema): ReadonlyArray<string> => Object.keys(schema.fields)

/** The records with only the named fields, or with every field when none is named. */
export const project = <S extends RowSchema>(
  schema: S,
  records: ReadonlyArray<S["Type"]>,
  fields: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<Row>, UnknownField> =>
  Effect.gen(function* () {
    const known = fieldsOf(schema)
    const unknown = fields.find((field) => !known.includes(field))
    if (unknown !== undefined) return yield* new UnknownField({ field: unknown, known })
    const wanted = fields.length === 0 ? known : fields
    const encode = Schema.encodeSync(schema)
    return records.map((record) => {
      const row = toRow(encode(record))
      return Object.fromEntries(wanted.map((field) => [field, row[field] ?? null]))
    })
  })
