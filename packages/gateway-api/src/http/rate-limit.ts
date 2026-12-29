import { Option } from "effect"

const windowMillis = 60_000

/** Counts a call by `key`; past `limit` calls in a minute, answers how many seconds are left until the next is taken. */
export type CallsPerMinute = (key: string, limit: number) => Option.Option<number>

/** Old windows go when a call comes in, never on a timer: a pending timer keeps a Durable Object awake, and billed. */
export const callsPerMinute = (): CallsPerMinute => {
  /** Windows are all as long, so the order they were opened in is the order they end in. */
  const windows = new Map<string, { readonly endsAt: number; calls: number }>()
  return (key, limit) => {
    const now = Date.now()
    for (const [opened, { endsAt }] of windows) {
      if (endsAt > now) break
      windows.delete(opened)
    }
    const window = windows.get(key) ?? { endsAt: now + windowMillis, calls: 0 }
    if (window.calls >= limit) return Option.some(Math.ceil((window.endsAt - now) / 1_000))
    window.calls += 1
    windows.set(key, window)
    return Option.none()
  }
}
