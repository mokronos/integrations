#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  Cabin,
  CrewMember,
  Inspection,
  InspectionFilter,
  Line,
  Mark,
  Part,
  Snag,
  SnagDetail,
  SnagFilter,
  SnagNumber
} from "./domain.ts"
import { Ropeway } from "./ropeway.ts"
import { fieldsOf, project, type Row, type RowSchema } from "./rows.ts"
import packageMetadata from "../package.json" with { type: "json" }

const defaultLimit = 30

const listFlags = (schema: RowSchema) => ({
  json: Flag.String("json").pipe(
    Flag.withMetavar("fields"),
    Flag.withDescription(`Print JSON with these comma-separated fields: ${fieldsOf(schema).join(", ")}`),
    Flag.optional
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withAlias("L"),
    Flag.withDefault(defaultLimit),
    Flag.withDescription(`Print at most this many, newest first (default: ${defaultLimit})`)
  )
})

const cell = (value: Row[string] | undefined): string =>
  value === null || value === undefined ? "-" : Array.isArray(value) ? value.join(",") : String(value)

const table = (columns: ReadonlyArray<string>, rows: ReadonlyArray<Row>): string => {
  const lines = [
    columns.map((column) => column.toUpperCase()),
    ...rows.map((row) => columns.map((column) => cell(row[column])))
  ]
  const widths = columns.map((_, index) => Math.max(...lines.map((line) => line[index]?.length ?? 0)))
  return lines
    .map((line) =>
      line
        .map((text, index) => text.padEnd(widths[index] ?? 0))
        .join("  ")
        .trimEnd()
    )
    .join("\n")
}

const printList = <S extends RowSchema>(
  schema: S,
  columns: ReadonlyArray<string>,
  records: ReadonlyArray<S["Type"]>,
  options: { readonly json: Option.Option<string>; readonly limit: number }
) =>
  Effect.gen(function* () {
    const shown = records.slice(0, options.limit)
    if (Option.isSome(options.json)) {
      const fields = options.json.value.split(",").map((field) => field.trim())
      yield* Console.log(JSON.stringify(yield* project(schema, shown, fields)))
    } else {
      yield* Console.log(table(columns, yield* project(schema, shown, columns)))
    }
    if (shown.length < records.length) {
      yield* Console.error(`Showing ${shown.length} of ${records.length}. Raise --limit to see more.`)
    }
  })

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional)

const present = <A>(values: Readonly<Record<string, Option.Option<A>>>): Readonly<Record<string, A>> =>
  Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) => (Option.isSome(value) ? [[name, value.value] as const] : []))
  )

const linesList = Command.make("list", listFlags(Line), (options) =>
  Effect.gen(function* () {
    const ropeway = yield* Ropeway
    yield* printList(Line, ["id", "name", "valley", "summit", "lengthMetres"], yield* ropeway.lines, options)
  })
).pipe(Command.withDescription("List the lines"))

const cabinsList = Command.make(
  "list",
  { line: optional("line", "Only cabins on this line, such as L-ULV"), ...listFlags(Cabin) },
  ({ line, ...options }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      const cabins = yield* ropeway.cabins(Option.getOrUndefined(line))
      yield* printList(Cabin, ["id", "line", "model", "seats", "running"], cabins, options)
    })
).pipe(Command.withDescription("List cabins"))

const cabinsShow = Command.make("show", { id: Argument.String("cabin") }, ({ id }) =>
  Effect.gen(function* () {
    const ropeway = yield* Ropeway
    yield* Console.log(JSON.stringify(yield* ropeway.cabin(id), null, 2))
  })
).pipe(Command.withDescription("Show one cabin as JSON"))

const inspectionsList = Command.make(
  "list",
  {
    cabin: optional("cabin", "Only inspections of this cabin, such as C-014"),
    kind: Flag.Literals("kind", ["grip", "brake", "door", "sway"]).pipe(
      Flag.withDescription("Only this kind of inspection"),
      Flag.optional
    ),
    result: Flag.Literals("result", ["pass", "watch", "fail"]).pipe(
      Flag.withDescription("Only inspections with this result"),
      Flag.optional
    ),
    from: optional("from", "First day done, inclusive, YYYY-MM-DD"),
    to: optional("to", "Last day done, inclusive, YYYY-MM-DD"),
    ...listFlags(Inspection)
  },
  ({ json, limit, ...filters }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      const filter = yield* Schema.decodeUnknownEffect(InspectionFilter)(present<string>(filters))
      const inspections = yield* ropeway.inspections(filter)
      yield* printList(Inspection, ["id", "cabin", "kind", "result", "doneOn", "doneBy"], inspections, { json, limit })
    })
).pipe(
  Command.withDescription("List inspections, newest first"),
  Command.withExamples([
    {
      command: "fjel inspections list --cabin C-014 --kind grip",
      description: "The grip history of one cabin"
    }
  ])
)

const snagsList = Command.make(
  "list",
  {
    state: Flag.Literals("state", ["open", "parked", "cleared"]).pipe(
      Flag.withDescription("Only snags in this state (default: every state)"),
      Flag.optional
    ),
    mark: optional("mark", "Only snags carrying this mark. See: fjel marks list"),
    line: optional("line", "Only snags on this line, such as L-ULV"),
    cabin: optional("cabin", "Only snags on this cabin, such as C-014"),
    raisedFrom: optional("raised-from", "First day raised, inclusive, YYYY-MM-DD"),
    raisedTo: optional("raised-to", "Last day raised, inclusive, YYYY-MM-DD"),
    search: optional("search", "Only snags with this text in the title or body"),
    ...listFlags(Snag)
  },
  ({ json, limit, ...filters }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      const filter = yield* Schema.decodeUnknownEffect(SnagFilter)(present<string>(filters))
      const snags = yield* ropeway.snags(filter)
      yield* printList(Snag, ["number", "state", "cabin", "title", "marks", "raisedAt"], snags, { json, limit })
    })
).pipe(
  Command.withDescription("List snags, newest first"),
  Command.withExamples([
    { command: "fjel snags list --state open --mark grip", description: "Open snags about grips" },
    {
      command: "fjel snags list --raised-from 2026-03-01 --raised-to 2026-03-31 --limit 500 --json number,title,state",
      description: "Every snag raised in March, as JSON"
    }
  ])
)

const snagNumber = Argument.Int("number").pipe(Argument.withDescription("Snag number, such as 1482"))

const printSnag = (snag: SnagDetail) => Console.log(JSON.stringify(snag, null, 2))

const snagsShow = Command.make("show", { number: snagNumber }, ({ number }) =>
  Effect.gen(function* () {
    const ropeway = yield* Ropeway
    yield* printSnag(yield* ropeway.snag(SnagNumber.make(number)))
  })
).pipe(Command.withDescription("Show one snag as JSON, with its remarks"))

const snagsRemark = Command.make(
  "remark",
  { number: snagNumber, text: Flag.String("text").pipe(Flag.withDescription("What to say")) },
  ({ number, text }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      yield* printSnag(yield* ropeway.remark(SnagNumber.make(number), text))
    })
).pipe(Command.withDescription("Leave a remark on a snag"))

const names = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar("marks"),
    Flag.withDescription(description),
    Flag.map((value) => value.split(",").map((mark) => mark.trim())),
    Flag.withDefault([])
  )

const snagsMark = Command.make(
  "mark",
  {
    number: snagNumber,
    add: names("add", "Comma-separated marks to put on"),
    remove: names("remove", "Comma-separated marks to take off")
  },
  ({ number, add, remove }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      yield* printSnag(yield* ropeway.mark(SnagNumber.make(number), { add, remove }))
    })
).pipe(
  Command.withDescription("Change the marks on a snag"),
  Command.withExamples([
    { command: "fjel snags mark 1482 --add ice,door --remove cold", description: "Put on two marks, take off one" }
  ])
)

const snagsClear = Command.make("clear", { number: snagNumber }, ({ number }) =>
  Effect.gen(function* () {
    const ropeway = yield* Ropeway
    yield* printSnag(yield* ropeway.clear(SnagNumber.make(number)))
  })
).pipe(Command.withDescription("Clear a snag: its work is done"))

const partsList = Command.make(
  "list",
  {
    low: Flag.Boolean("low").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Only parts at or below their reorder level")
    ),
    ...listFlags(Part)
  },
  ({ low, ...options }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      yield* printList(Part, ["sku", "name", "stock", "reorderAt"], yield* ropeway.parts(low), options)
    })
).pipe(Command.withDescription("List spare parts and their stock"))

const crewList = Command.make(
  "list",
  { station: optional("station", "Only crew based at this station, such as BRU"), ...listFlags(CrewMember) },
  ({ station, ...options }) =>
    Effect.gen(function* () {
      const ropeway = yield* Ropeway
      const crew = yield* ropeway.crew(Option.getOrUndefined(station))
      yield* printList(CrewMember, ["id", "name", "station", "role"], crew, options)
    })
).pipe(Command.withDescription("List the crew"))

const marksList = Command.make("list", listFlags(Mark), (options) =>
  Effect.gen(function* () {
    const ropeway = yield* Ropeway
    yield* printList(Mark, ["name", "meaning"], yield* ropeway.marks, options)
  })
).pipe(Command.withDescription("List the marks and what each means"))

const fjel = Command.make("fjel").pipe(
  Command.withDescription(
    "Maintenance records of the Fjel cable cars. Crews raise snags against a line or a cabin, tag them with marks, " +
      "discuss them in remarks, and clear them once fixed. Every list prints a table, or JSON with --json <fields>."
  ),
  Command.withExamples([
    { command: "fjel snags list --state open", description: "What still needs fixing" },
    { command: "fjel snags list --json number,title,marks", description: "The same records for a script" }
  ]),
  Command.withSubcommands([
    Command.make("snags").pipe(
      Command.withDescription("Defects that crews or telemetry raised"),
      Command.withSubcommands([snagsList, snagsShow, snagsRemark, snagsMark, snagsClear])
    ),
    Command.make("inspections").pipe(
      Command.withDescription("Periodic grip, brake, door and sway checks"),
      Command.withSubcommands([inspectionsList])
    ),
    Command.make("cabins").pipe(
      Command.withDescription("Cabins and the line each hangs on"),
      Command.withSubcommands([cabinsList, cabinsShow])
    ),
    Command.make("parts").pipe(Command.withDescription("Spare parts and stock"), Command.withSubcommands([partsList])),
    Command.make("lines").pipe(Command.withDescription("Cable car lines"), Command.withSubcommands([linesList])),
    Command.make("crew").pipe(Command.withDescription("Who works where"), Command.withSubcommands([crewList])),
    Command.make("marks").pipe(
      Command.withDescription("The marks a snag can carry"),
      Command.withSubcommands([marksList])
    )
  ])
)

const reported = (message: string) =>
  Effect.gen(function* () {
    yield* Console.error(`error: ${message}`)
    process.exitCode = 2
  })

if (import.meta.main) {
  await Effect.runPromise(
    Command.run(fjel, { version: packageMetadata.version }).pipe(
      Effect.catchTags({
        ShowHelp: ({ errors }) =>
          Effect.sync(() => {
            if (errors.length > 0) process.exitCode = 2
          }),
        NotFound: (failure) => reported(failure.message),
        UnknownField: (failure) => reported(failure.message),
        SchemaError: (failure) => reported(failure.message)
      }),
      Effect.provide(Layer.merge(Ropeway.layer, BunServices.layer))
    )
  )
}
