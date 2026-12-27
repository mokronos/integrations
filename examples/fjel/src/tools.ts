/** One MCP tool per CLI command. */
import { Effect, Schema } from "effect"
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
  SnagNumber,
  type NotFound,
  type UnknownField
} from "./domain.ts"
import { Ropeway } from "./ropeway.ts"
import { fieldsOf, project, Row, type RowSchema } from "./rows.ts"

/** How list tools hand out their records. */
export interface Listing {
  readonly maximumPage: number
  /** Whether callers can ask for only some fields of each record. */
  readonly selectable: boolean
}

const defaultPage = 30
const usualListing: Listing = { maximumPage: 100, selectable: true }

export interface Tool {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly input: Schema.Top
  readonly output: Schema.Top
  readonly run: (input: Row) => Effect.Effect<Row, NotFound | UnknownField | Schema.SchemaError, Ropeway>
}

export const listTool = <F extends Schema.Struct.Fields, S extends RowSchema>(
  definition: {
    readonly name: string
    readonly description: string
    readonly filter: Schema.Struct<F> & { readonly DecodingServices: never }
    readonly item: S
    readonly load: (
      ropeway: Ropeway["Service"],
      filter: Schema.Struct<F>["Type"]
    ) => Effect.Effect<ReadonlyArray<S["Type"]>>
  },
  { maximumPage, selectable }: Listing = usualListing
): Tool => {
  const Page = Schema.Struct({
    fields: Schema.optionalKey(
      Schema.Array(Schema.Literals(fieldsOf(definition.item))).annotate({
        description: "Return only these fields of each item. Leave out for all of them"
      })
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumPage })).annotate({
        description: `Items per page (default ${Math.min(defaultPage, maximumPage)}, at most ${maximumPage})`
      })
    ),
    cursor: Schema.optionalKey(Schema.String.annotate({ description: "nextCursor of the previous page" }))
  })
  const optionalFields = Object.fromEntries(
    Object.entries(definition.item.fields).map(([name, field]) => [name, Schema.optionalKey(field)])
  )
  const decodeFilter = Schema.decodeUnknownEffect(definition.filter)
  const decodePage = Schema.decodeUnknownEffect(Page)
  return {
    name: definition.name,
    description: `${definition.description}. Returns one page; follow nextCursor for the rest`,
    readOnly: true,
    input: Schema.Struct({
      ...definition.filter.fields,
      ...(selectable ? Page.fields : { limit: Page.fields.limit, cursor: Page.fields.cursor })
    }),
    output: Schema.Struct({
      total: Schema.Int.annotate({ description: "How many match, across all pages" }),
      items: Schema.Array(Schema.Struct(optionalFields)),
      nextCursor: Schema.NullOr(Schema.String)
    }),
    run: (input) =>
      Effect.gen(function* () {
        const { fields = [], limit = Math.min(defaultPage, maximumPage), cursor = "0" } = yield* decodePage(input)
        const records = yield* definition.load(yield* Ropeway, yield* decodeFilter(input))
        const end = Number(cursor) + limit
        return {
          total: records.length,
          items: yield* project(definition.item, records.slice(Number(cursor), end), fields),
          nextCursor: end < records.length ? String(end) : null
        }
      })
  }
}

const itemTool = <F extends Schema.Struct.Fields, S extends RowSchema>(definition: {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly input: Schema.Struct<F> & { readonly DecodingServices: never }
  readonly item: S
  readonly run: (ropeway: Ropeway["Service"], input: Schema.Struct<F>["Type"]) => Effect.Effect<S["Type"], NotFound>
}): Tool => {
  const decode = Schema.decodeUnknownEffect(definition.input)
  const encode = Schema.encodeSync(definition.item)
  const toRow = Schema.decodeUnknownSync(Row)
  return {
    name: definition.name,
    description: definition.description,
    readOnly: definition.readOnly,
    input: definition.input,
    output: definition.item,
    run: (input) =>
      Effect.gen(function* () {
        return toRow(encode(yield* definition.run(yield* Ropeway, yield* decode(input))))
      })
  }
}

const number = SnagNumber.annotate({ description: "Snag number, such as 1482" })
const markNames = Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Names from list_marks" }))

export const toolsWith = (listing: Listing): ReadonlyArray<Tool> => [
  listTool(
    {
      name: "list_snags",
      description: "List snags, the defects that crews or telemetry raised, newest first",
      filter: SnagFilter,
      item: Snag,
      load: (ropeway, filter) => ropeway.snags(filter)
    },
    listing
  ),
  itemTool({
    name: "get_snag",
    description: "Read one snag with its remarks",
    readOnly: true,
    input: Schema.Struct({ number }),
    item: SnagDetail,
    run: (ropeway, input) => ropeway.snag(input.number)
  }),
  itemTool({
    name: "add_snag_remark",
    description: "Leave a remark on a snag",
    readOnly: false,
    input: Schema.Struct({ number, text: Schema.String }),
    item: SnagDetail,
    run: (ropeway, input) => ropeway.remark(input.number, input.text)
  }),
  itemTool({
    name: "change_snag_marks",
    description: "Put marks on a snag or take them off",
    readOnly: false,
    input: Schema.Struct({ number, add: markNames, remove: markNames }),
    item: SnagDetail,
    run: (ropeway, { number: snag, add = [], remove = [] }) => ropeway.mark(snag, { add, remove })
  }),
  itemTool({
    name: "clear_snag",
    description: "Clear a snag: its work is done",
    readOnly: false,
    input: Schema.Struct({ number }),
    item: SnagDetail,
    run: (ropeway, input) => ropeway.clear(input.number)
  }),
  listTool(
    {
      name: "list_inspections",
      description: "List periodic grip, brake, door and sway inspections, newest first",
      filter: InspectionFilter,
      item: Inspection,
      load: (ropeway, filter) => ropeway.inspections(filter)
    },
    listing
  ),
  listTool(
    {
      name: "list_cabins",
      description: "List cabins and the line each hangs on",
      filter: Schema.Struct({
        line: Schema.optionalKey(Schema.String.annotate({ description: "Only cabins on this line, such as L-ULV" }))
      }),
      item: Cabin,
      load: (ropeway, { line }) => ropeway.cabins(line)
    },
    listing
  ),
  itemTool({
    name: "get_cabin",
    description: "Read one cabin",
    readOnly: true,
    input: Schema.Struct({ id: Schema.String.annotate({ description: "Cabin id, such as C-014" }) }),
    item: Cabin,
    run: (ropeway, input) => ropeway.cabin(input.id)
  }),
  listTool(
    {
      name: "list_parts",
      description: "List spare parts and their stock",
      filter: Schema.Struct({
        low: Schema.optionalKey(Schema.Boolean.annotate({ description: "Only parts at or below their reorder level" }))
      }),
      item: Part,
      load: (ropeway, { low = false }) => ropeway.parts(low)
    },
    listing
  ),
  listTool(
    {
      name: "list_lines",
      description: "List the cable car lines",
      filter: Schema.Struct({}),
      item: Line,
      load: (ropeway) => ropeway.lines
    },
    listing
  ),
  listTool(
    {
      name: "list_crew",
      description: "List the crew",
      filter: Schema.Struct({
        station: Schema.optionalKey(
          Schema.String.annotate({ description: "Only crew based at this station, such as BRU" })
        )
      }),
      item: CrewMember,
      load: (ropeway, { station }) => ropeway.crew(station)
    },
    listing
  ),
  listTool(
    {
      name: "list_marks",
      description: "List the marks a snag can carry and what each means",
      filter: Schema.Struct({}),
      item: Mark,
      load: (ropeway) => ropeway.marks
    },
    listing
  )
]

export const tools = toolsWith(usualListing)
