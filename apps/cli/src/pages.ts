import { Option, Schema } from "effect"
import { isJsonObject, property } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

/**
 * How a tool's next page is asked for: by an argument set to a cursor the last
 * result carries (`after=pageInfo.endCursor`), or by one that counts up
 * (`page`). MCP leaves paging to each tool, so the caller names both.
 */
export const Paging = Schema.String.check(Schema.isPattern(/^[^=\s]+(=[^=\s]+)?$/)).pipe(Schema.brand("Paging"))
export type Paging = typeof Paging.Type

const decodeCursor = Schema.decodeUnknownOption(Schema.Union([Schema.NonEmptyString, Schema.Finite]))

const lists = (result: Json): ReadonlyArray<ReadonlyArray<Json>> =>
  Array.isArray(result)
    ? [result]
    : isJsonObject(result)
      ? Object.values(result).filter((value): value is ReadonlyArray<Json> => Array.isArray(value))
      : []

/** What a result says when no page follows it, under the names GraphQL connections and REST APIs use. */
const saysLast = (page: Json): boolean =>
  ["hasNextPage", "has_next_page", "hasMore", "has_more"].some((name) => property(page, name) === false)

/** A counted page past the last one comes back without items, or as the same page again. */
const isPastTheEnd = (result: Json, previous: Json | undefined): boolean =>
  lists(result).every((items) => items.length === 0) || JSON.stringify(result) === JSON.stringify(previous)

/** A caller reads the cursor off what `i` prints, where `result` is a field of its own. */
const pathInResult = (path: ReadonlyArray<string>, result: Json): ReadonlyArray<string> =>
  path[0] === "result" && property(result, "result") === null ? path.slice(1) : path

/** The arguments of the page after `result`; none when that was the last one. */
export const nextPage = (
  paging: Paging,
  arguments_: Json,
  result: Json,
  previous: Json | undefined
): Option.Option<Json> => {
  if (!isJsonObject(arguments_)) return Option.none()
  const [argument = "", source] = paging.split("=")
  if (source !== undefined) {
    const path = pathInResult(source.split("."), result)
    if (saysLast(path.slice(0, -1).reduce(property, result))) return Option.none()
    return decodeCursor(path.reduce(property, result)).pipe(
      Option.filter((cursor) => cursor !== arguments_[argument]),
      Option.map((cursor) => ({ ...arguments_, [argument]: cursor }))
    )
  }
  if (isPastTheEnd(result, previous)) return Option.none()
  const current = Option.getOrElse(Schema.decodeUnknownOption(Schema.Int)(arguments_[argument]), () => 1)
  return Option.some({ ...arguments_, [argument]: current + 1 })
}
