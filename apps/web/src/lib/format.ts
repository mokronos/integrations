export const when = (value: Date | null): string =>
  value === null
    ? "—"
    : value.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })

export const until = (value: Date): string => {
  const seconds = Math.round((value.getTime() - Date.now()) / 1000)
  if (seconds <= 0) return "expired"
  if (seconds < 60) return `in ${seconds}s`
  if (seconds < 3600) return `in ${Math.round(seconds / 60)}m`
  if (seconds < 86_400) return `in ${Math.round(seconds / 3600)}h`
  return `in ${Math.round(seconds / 86_400)}d`
}

export const pluralise = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`
