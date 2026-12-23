import { Schema } from "effect"

const describe = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description })

export const LineId = Schema.String.pipe(Schema.brand("LineId"))
export type LineId = typeof LineId.Type
export const CabinId = Schema.String.pipe(Schema.brand("CabinId"))
export type CabinId = typeof CabinId.Type
export const CrewId = Schema.String.pipe(Schema.brand("CrewId"))
export type CrewId = typeof CrewId.Type
export const Sku = Schema.String.pipe(Schema.brand("Sku"))
export type Sku = typeof Sku.Type
export const SnagNumber = Schema.Int.pipe(Schema.brand("SnagNumber"))
export type SnagNumber = typeof SnagNumber.Type

export const SnagState = Schema.Literals(["open", "parked", "cleared"])
export type SnagState = typeof SnagState.Type
export const InspectionKind = Schema.Literals(["grip", "brake", "door", "sway"])
export type InspectionKind = typeof InspectionKind.Type
export const InspectionResult = Schema.Literals(["pass", "watch", "fail"])
export type InspectionResult = typeof InspectionResult.Type

export const Line = Schema.Struct({
  id: describe(LineId, "Line id, such as L-ULV"),
  name: Schema.String,
  valley: describe(Schema.String, "Valley station code"),
  summit: describe(Schema.String, "Summit station code"),
  lengthMetres: Schema.Int
})
export type Line = typeof Line.Type

export const Cabin = Schema.Struct({
  id: describe(CabinId, "Cabin id, such as C-014"),
  line: LineId,
  model: Schema.String,
  seats: Schema.Int,
  running: describe(Schema.Boolean, "Whether the cabin is on the rope")
})
export type Cabin = typeof Cabin.Type

export const Inspection = Schema.Struct({
  id: Schema.String,
  cabin: CabinId,
  kind: InspectionKind,
  result: describe(InspectionResult, "watch passes, but is looked at again early"),
  doneOn: describe(Schema.String, "YYYY-MM-DD"),
  doneBy: CrewId,
  note: Schema.String
})
export type Inspection = typeof Inspection.Type

export const Part = Schema.Struct({
  sku: Sku,
  name: Schema.String,
  stock: describe(Schema.Int, "Pieces on the shelf"),
  reorderAt: describe(Schema.Int, "Purchasing orders more once stock is at or below this")
})
export type Part = typeof Part.Type

export const CrewMember = Schema.Struct({
  id: CrewId,
  name: Schema.String,
  station: Schema.String,
  role: Schema.Literals(["rigger", "electrician", "operator"])
})
export type CrewMember = typeof CrewMember.Type

export const Mark = Schema.Struct({ name: Schema.String, meaning: Schema.String })
export type Mark = typeof Mark.Type

export const Snag = Schema.Struct({
  number: SnagNumber,
  title: Schema.String,
  state: describe(SnagState, "parked snags wait for a part or for weather; cleared ones are done"),
  line: LineId,
  cabin: describe(Schema.NullOr(CabinId), "null when the snag is about the line itself"),
  marks: Schema.Array(Schema.String),
  remarks: describe(Schema.Int, "How many remarks the crew left"),
  awaiting: describe(Schema.Array(Sku), "Parts this snag cannot be cleared without"),
  raisedAt: describe(Schema.String, "UTC timestamp"),
  raisedBy: CrewId,
  clearedAt: Schema.NullOr(Schema.String),
  body: Schema.String
})
export type Snag = typeof Snag.Type

export const Remark = Schema.Struct({ at: Schema.String, by: Schema.String, text: Schema.String })
export type Remark = typeof Remark.Type

export const SnagDetail = Schema.Struct({ ...Snag.fields, remarkLog: Schema.Array(Remark) })
export type SnagDetail = typeof SnagDetail.Type

const day = (description: string) =>
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/, { message: "Expected a day as YYYY-MM-DD" })).annotate({
    description
  })

export const SnagFilter = Schema.Struct({
  state: Schema.optionalKey(SnagState),
  mark: Schema.optionalKey(describe(Schema.String, "Only snags carrying this mark")),
  line: Schema.optionalKey(Schema.String),
  cabin: Schema.optionalKey(Schema.String),
  raisedFrom: Schema.optionalKey(day("First day raised, inclusive, YYYY-MM-DD")),
  raisedTo: Schema.optionalKey(day("Last day raised, inclusive, YYYY-MM-DD")),
  search: Schema.optionalKey(describe(Schema.String, "Text in the title or body"))
})
export type SnagFilter = typeof SnagFilter.Type

export const InspectionFilter = Schema.Struct({
  cabin: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(InspectionKind),
  result: Schema.optionalKey(InspectionResult),
  from: Schema.optionalKey(day("First day done, inclusive, YYYY-MM-DD")),
  to: Schema.optionalKey(day("Last day done, inclusive, YYYY-MM-DD"))
})
export type InspectionFilter = typeof InspectionFilter.Type

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  resource: Schema.Literals(["snag", "cabin", "mark"]),
  id: Schema.String
}) {
  override get message(): string {
    return `No ${this.resource} ${this.id}. List them with: fjel ${this.resource}s list`
  }
}

export class UnknownField extends Schema.TaggedError<UnknownField>()("UnknownField", {
  field: Schema.String,
  known: Schema.Array(Schema.String)
}) {
  override get message(): string {
    return `Unknown field "${this.field}". Available fields: ${this.known.join(", ")}`
  }
}
