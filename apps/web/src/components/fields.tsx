import { isJsonObject, isJsonString, type Json } from "@integragents/contracts"
import type { ReactNode } from "react"

import { CodeBlock, highlight } from "@/components/code-block"

const longestInline = 80

const isInline = (text: string): boolean => text.length <= longestInline && !text.includes("\n")

export function Fields({ children }: { readonly children: ReactNode }) {
  return (
    <div className="@container">
      <dl className="space-y-3">{children}</dl>
    </div>
  )
}

export function Field({ label, children }: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1 @xl:grid-cols-[8rem_minmax(0,1fr)] @xl:gap-4">
      <dt className="text-muted-foreground text-xs leading-5 break-words">{label}</dt>
      <dd className="min-w-0 text-xs leading-5 break-words">{children}</dd>
    </div>
  )
}

function JsonValue({ value, label }: { readonly value: Json; readonly label: string }) {
  if (value === "") return <span className="text-muted-foreground">Empty text</span>
  const text = isJsonString(value) ? value : JSON.stringify(value, null, 2)
  return isInline(text) ? (
    <span className="font-mono whitespace-pre-wrap">{isJsonString(value) ? text : highlight(text)}</span>
  ) : (
    <CodeBlock text={text} label={label} />
  )
}

/** One field for each entry of an object, its text written out rather than escaped; one for anything else. */
export function JsonFields({ value, label }: { readonly value: Json; readonly label: string }) {
  if (!isJsonObject(value)) {
    return (
      <Field label={label}>
        <JsonValue value={value} label={label} />
      </Field>
    )
  }
  const entries = Object.entries(value)
  if (entries.length === 0) return <Field label={label}>None</Field>
  return entries.map(([name, entry]) => (
    <Field key={name} label={<span className="font-mono">{name}</span>}>
      <JsonValue value={entry} label={name} />
    </Field>
  ))
}
