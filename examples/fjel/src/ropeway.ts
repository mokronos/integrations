import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Clock, Config, Context, Effect, Layer, Schema } from "effect"
import {
  NotFound,
  Snag,
  SnagDetail,
  type Cabin,
  type CrewMember,
  type Inspection,
  type InspectionFilter,
  type Line,
  type Mark,
  type Part,
  type SnagFilter,
  type SnagNumber
} from "./domain.ts"
import { seed } from "./seed.ts"

const StoredSnag = Schema.fromJsonString(SnagDetail)
const decodeSnag = Schema.decodeUnknownSync(StoredSnag)
const decodeSummary = Schema.decodeUnknownSync(Schema.fromJsonString(Snag))
const encodeSnag = Schema.encodeSync(StoredSnag)

const open = (file: string): Database => {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true })
  const database = new Database(file, { create: true })
  database.run("pragma busy_timeout = 5000")
  database.run("create table if not exists snag (number integer primary key, body text not null)")
  database
    .transaction(() => {
      if (database.query("select 1 from snag limit 1").get() !== null) return
      const insert = database.prepare("insert into snag (number, body) values (?, ?)")
      for (const snag of seed.snags) insert.run(snag.number, encodeSnag(snag))
    })
    .immediate()
  return database
}

const matches =
  (filter: SnagFilter) =>
  (snag: Snag): boolean => {
    const raisedOn = snag.raisedAt.slice(0, 10)
    const needle = filter.search?.toLowerCase()
    return (
      (filter.state === undefined || snag.state === filter.state) &&
      (filter.mark === undefined || snag.marks.includes(filter.mark)) &&
      (filter.line === undefined || snag.line === filter.line) &&
      (filter.cabin === undefined || snag.cabin === filter.cabin) &&
      (filter.raisedFrom === undefined || raisedOn >= filter.raisedFrom) &&
      (filter.raisedTo === undefined || raisedOn <= filter.raisedTo) &&
      (needle === undefined || `${snag.title}\n${snag.body}`.toLowerCase().includes(needle))
    )
  }

export interface MarkChange {
  readonly add: ReadonlyArray<string>
  readonly remove: ReadonlyArray<string>
}

/** The maintenance records of the operator. Listings are newest first. */
export class Ropeway extends Context.Service<
  Ropeway,
  {
    readonly lines: Effect.Effect<ReadonlyArray<Line>>
    readonly crew: (station?: string) => Effect.Effect<ReadonlyArray<CrewMember>>
    readonly marks: Effect.Effect<ReadonlyArray<Mark>>
    readonly parts: (low: boolean) => Effect.Effect<ReadonlyArray<Part>>
    readonly cabins: (line?: string) => Effect.Effect<ReadonlyArray<Cabin>>
    readonly cabin: (id: string) => Effect.Effect<Cabin, NotFound>
    readonly inspections: (filter: InspectionFilter) => Effect.Effect<ReadonlyArray<Inspection>>
    readonly snags: (filter: SnagFilter) => Effect.Effect<ReadonlyArray<Snag>>
    readonly snag: (number: SnagNumber) => Effect.Effect<SnagDetail, NotFound>
    readonly remark: (number: SnagNumber, text: string) => Effect.Effect<SnagDetail, NotFound>
    readonly mark: (number: SnagNumber, change: MarkChange) => Effect.Effect<SnagDetail, NotFound>
    readonly clear: (number: SnagNumber) => Effect.Effect<SnagDetail, NotFound>
  }
>()("fjel/Ropeway") {
  static readonly layerAt = (file: string) =>
    Layer.effect(
      Ropeway,
      Effect.gen(function* () {
        const database = yield* Effect.acquireRelease(
          Effect.sync(() => open(file)),
          (opened) => Effect.sync(() => opened.close())
        )
        const all = database.query<{ readonly body: string }, []>("select body from snag order by number desc")
        const one = database.query<{ readonly body: string }, [number]>("select body from snag where number = ?")
        const save = database.query<null, [string, number]>("update snag set body = ? where number = ?")

        const change = (number: SnagNumber, update: (snag: SnagDetail) => SnagDetail) =>
          Effect.suspend(() => {
            const updated = database
              .transaction(() => {
                const row = one.get(number)
                if (row === null) return undefined
                const next = update(decodeSnag(row.body))
                save.run(encodeSnag(next), number)
                return next
              })
              .immediate()
            return updated === undefined
              ? Effect.fail(new NotFound({ resource: "snag", id: String(number) }))
              : Effect.succeed(updated)
          })

        const timestamp = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString())

        return {
          lines: Effect.succeed(seed.lines),
          crew: (station) =>
            Effect.succeed(seed.crew.filter((member) => station === undefined || member.station === station)),
          marks: Effect.succeed(seed.marks),
          parts: (low) => Effect.succeed(seed.parts.filter((part) => !low || part.stock <= part.reorderAt)),
          cabins: (line) => Effect.succeed(seed.cabins.filter((cabin) => line === undefined || cabin.line === line)),
          cabin: (id) => {
            const cabin = seed.cabins.find((candidate) => candidate.id === id)
            return cabin === undefined ? Effect.fail(new NotFound({ resource: "cabin", id })) : Effect.succeed(cabin)
          },
          inspections: (filter) =>
            Effect.succeed(
              seed.inspections
                .filter(
                  (inspection) =>
                    (filter.cabin === undefined || inspection.cabin === filter.cabin) &&
                    (filter.kind === undefined || inspection.kind === filter.kind) &&
                    (filter.result === undefined || inspection.result === filter.result) &&
                    (filter.from === undefined || inspection.doneOn >= filter.from) &&
                    (filter.to === undefined || inspection.doneOn <= filter.to)
                )
                .toReversed()
            ),
          snags: (filter) =>
            Effect.sync(() =>
              all
                .all()
                .map((row) => decodeSummary(row.body))
                .filter(matches(filter))
            ),
          snag: (number) =>
            Effect.suspend(() => {
              const row = one.get(number)
              return row === null
                ? Effect.fail(new NotFound({ resource: "snag", id: String(number) }))
                : Effect.succeed(decodeSnag(row.body))
            }),
          remark: (number, text) =>
            Effect.flatMap(timestamp, (at) =>
              change(number, (snag) => ({
                ...snag,
                remarks: snag.remarks + 1,
                remarkLog: [...snag.remarkLog, { at, by: "you", text }]
              }))
            ),
          mark: (number, { add, remove }) => {
            const unknown = add.find((name) => !seed.marks.some((mark) => mark.name === name))
            return unknown === undefined
              ? change(number, (snag) => ({
                  ...snag,
                  marks: [...new Set([...snag.marks, ...add])].filter((name) => !remove.includes(name))
                }))
              : Effect.fail(new NotFound({ resource: "mark", id: unknown }))
          },
          clear: (number) =>
            Effect.flatMap(timestamp, (at) =>
              change(number, (snag) => ({ ...snag, state: "cleared", awaiting: [], clearedAt: at }))
            )
        }
      })
    )

  static readonly layer = Layer.unwrap(
    Effect.map(
      Config.String("FJEL_DB").pipe(Config.withDefault(path.join(homedir(), ".local", "share", "fjel", "fjel.sqlite"))),
      Ropeway.layerAt
    )
  )
}
