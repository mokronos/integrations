import { CopyButton, copyButtonOverlay } from "@/components/ui/copy-button"

const tokenPattern = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g

export const highlight = (text: string): ReadonlyArray<React.ReactNode> => {
  const nodes: Array<React.ReactNode> = []
  let cursor = 0
  for (const match of text.matchAll(tokenPattern)) {
    const start = match.index
    if (start > cursor) nodes.push(text.slice(cursor, start))
    const [whole, string, colon, keyword, number] = match
    if (string !== undefined) {
      nodes.push(
        <span key={start} className={colon === undefined ? "text-syntax-string" : "text-syntax-key"}>
          {string}
        </span>
      )
      if (colon !== undefined) nodes.push(colon)
    } else if (keyword !== undefined) {
      nodes.push(
        <span key={start} className="text-syntax-keyword">
          {whole}
        </span>
      )
    } else if (number !== undefined) {
      nodes.push(
        <span key={start} className="text-syntax-number">
          {whole}
        </span>
      )
    }
    cursor = start + whole.length
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return nodes
}

export function CodeBlock({ text, label }: { readonly text: string; readonly label: string }) {
  return (
    <div className="relative">
      <pre className="bg-muted/60 max-h-96 overflow-auto rounded-md py-2.5 pr-10 pl-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
        {highlight(text)}
      </pre>
      <CopyButton value={text} label={label} className={copyButtonOverlay} />
    </div>
  )
}
