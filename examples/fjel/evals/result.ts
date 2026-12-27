import { Schema } from "effect"
import { CaseId } from "./cases.ts"

export const Result = Schema.Struct({
  case: CaseId,
  passed: Schema.Boolean,
  failedAsInRealUse: Schema.Boolean,
  checks: Schema.Record(Schema.String, Schema.Boolean),
  calls: Schema.Int,
  seconds: Schema.Number,
  dollars: Schema.Number
})
export type Result = typeof Result.Type
