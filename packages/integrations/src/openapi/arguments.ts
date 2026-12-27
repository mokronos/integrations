import { Option } from "effect"
import { isJsonObject, type Json } from "@integragents/contracts"
import type { HttpCall } from "../tool.ts"

interface SplitArguments {
  readonly parameters: Record<string, Json>
  readonly requestBody: Option.Option<Json>
  readonly unknown: ReadonlyArray<string>
}

export const splitArguments = (call: HttpCall, input: Json): SplitArguments => {
  if (!isJsonObject(input)) {
    return {
      parameters: {},
      requestBody: Option.fromNullishOr(input),
      unknown: []
    }
  }

  const parameters: Record<string, Json> = {}
  const unknown: Array<string> = []
  let requestBody = Option.none<Json>()

  for (const [name, value] of Object.entries(input)) {
    const location = call.locations[name]
    if (location === undefined) {
      unknown.push(name)
      continue
    }
    if (location === "body") requestBody = Option.some(value)
    else parameters[name] = value
  }
  return { parameters, requestBody, unknown }
}

export const missingArguments = (call: HttpCall, parameters: Readonly<Record<string, Json>>): ReadonlyArray<string> =>
  call.parameters
    .filter((parameter) => parameter.required && parameters[parameter.argument] === undefined)
    .map((parameter) => parameter.argument)
