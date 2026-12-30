import { isJsonObject, isJsonString, type Json } from "./json.ts"

const longest = 240

const line = (value: Json): string =>
  (isJsonString(value) ? value : JSON.stringify(value))
    .slice(0, longest * 4)
    .replace(/\s+/g, " ")
    .trim()

/** What a call was made with, on one line: the value alone when there is only one argument. */
export const argumentsPreview = (value: Json): string => {
  const entries = isJsonObject(value) ? Object.entries(value) : [["", value] as const]
  const [only, ...others] = entries
  const text =
    only === undefined
      ? ""
      : others.length === 0
        ? line(only[1])
        : entries.map(([key, argument]) => `${key}: ${line(argument)}`).join(" · ")
  return text.length > longest ? `${text.slice(0, longest)}…` : text
}
