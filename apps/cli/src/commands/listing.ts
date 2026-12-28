import { ConnectionName } from "@integragents/contracts"
import type { Json, JsonEncodable } from "@integragents/contracts"
import type { Effect } from "effect"
import { Option } from "effect"
import { Flag } from "effect/cli"
import { jsonOutput, pageFields, withNext, writeStdoutLine } from "../output.ts"
import type { Page, Window } from "../output.ts"

export const verboseFlag = () =>
  Flag.Boolean("verbose").pipe(
    Flag.withDefault(false),
    Flag.withAlias("v"),
    Flag.withDescription("Show complete objects, pretty-printed")
  )

export const limitFlag = (byDefault = "all of them") =>
  Flag.Int("limit").pipe(Flag.optional, Flag.withDescription(`Return at most this many rows (default: ${byDefault})`))

export const offsetFlag = () =>
  Flag.Int("offset").pipe(
    Flag.optional,
    Flag.withDescription("Skip this many rows. Listings are ordered, so a window is stable")
  )

export const connectionFlag = (description: string) =>
  Flag.String("connection").pipe(Flag.withSchema(ConnectionName), Flag.optional, Flag.withDescription(description))

export const sharedFlag = (description: string) =>
  Flag.Boolean("shared").pipe(Flag.withDefault(false), Flag.withDescription(description))

export const window = (limit: Option.Option<number>, offset: Option.Option<number>): Window => ({
  limit: Option.getOrUndefined(limit),
  offset: Option.getOrUndefined(offset)
})

export const sortedBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string): ReadonlyArray<A> =>
  [...items].sort((left, right) => key(left).localeCompare(key(right)))

export const listing = <A>(
  result: Page<A>,
  options: {
    readonly key: string
    readonly verbose: boolean
    readonly row: (item: A) => JsonEncodable
    readonly next?: string
    readonly extra?: Record<string, Json>
  }
): Effect.Effect<void> =>
  writeStdoutLine(
    jsonOutput(
      withNext(
        {
          ...options.extra,
          [options.key]: result.items.map(options.row),
          ...pageFields(result, "window with --limit/--offset")
        },
        options.next
      ),
      options.verbose
    )
  )
