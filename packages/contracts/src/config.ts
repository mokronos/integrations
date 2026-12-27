import { Config, Option } from "effect"

/** A shell exports "" for a variable named without a value, so blank counts as unset. */
export const optionalText = (name: string): Config.Config<Option.Option<string>> =>
  Config.option(Config.String(name)).pipe(
    Config.map(
      Option.flatMap((value) => {
        const trimmed = value.trim()
        return trimmed.length === 0 ? Option.none() : Option.some(trimmed)
      })
    )
  )
