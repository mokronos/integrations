/**
 * Black-box tests drive the product from outside, through its CLIs, HTTP, MCP,
 * and the published client, so they import none of its internals.
 *
 *   bun run scripts/check-test-boundary.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { type Argument, type StringLiteral, Visitor, parseSync } from "oxc-parser"

const root = path.resolve(import.meta.dirname, "..")

const blackBoxTests = [
  "apps/cli/test/acceptance.test.ts",
  "apps/cli/test/remote.acceptance.ts",
  "apps/host-cloudflare/test"
]

const allowedPackages = [
  "effect",
  "vitest",
  "@effect/vitest",
  "@modelcontextprotocol/client",
  "@integragents/client",
  "@integragents/contracts",
  "alchemy",
  "@alchemy.run/cloudflare",
  "@alchemy.run/test"
]

/** Deployments a test stands up and then talks to over the network. */
const harnesses = new Set(["apps/host-cloudflare/alchemy.run.ts"].map((file) => path.join(root, file)))

const isPackageAllowed = (specifier: string): boolean =>
  specifier.startsWith("node:") ||
  allowedPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`))

const filesUnder = (entry: string): ReadonlyArray<string> =>
  statSync(entry).isDirectory()
    ? readdirSync(entry).flatMap((name) => filesUnder(path.join(entry, name)))
    : /\.[cm]?tsx?$/.test(entry)
      ? [entry]
      : []

const isText = Schema.is(Schema.String)

const isStringLiteral = (node: Argument): node is StringLiteral => node.type === "Literal" && isText(node.value)

const moduleSpecifiers = (file: string, source: string): ReadonlyArray<StringLiteral> => {
  const found: Array<StringLiteral> = []
  const add = (specifier: Argument | null | undefined): void => {
    if (specifier && isStringLiteral(specifier)) found.push(specifier)
  }
  const { program, errors } = parseSync(file, source)
  const [error] = errors
  if (error !== undefined) throw new Error(`${path.relative(root, file)}: ${error.message}`)
  new Visitor({
    ImportDeclaration: (node) => add(node.source),
    ExportAllDeclaration: (node) => add(node.source),
    ExportNamedDeclaration: (node) => add(node.source),
    ImportExpression: (node) => add(node.source),
    TSImportType: (node) => add(node.source),
    CallExpression: (node) => {
      if (node.callee.type === "Identifier" && node.callee.name === "require") add(node.arguments[0])
    }
  }).visit(program)
  return found
}

const problems: Array<string> = []
const checked = new Set<string>()

const check = (file: string, testDirectory: string): void => {
  if (checked.has(file)) return
  checked.add(file)
  const source = readFileSync(file, "utf8")
  for (const literal of moduleSpecifiers(file, source)) {
    const specifier = literal.value
    if (specifier.startsWith(".")) {
      const target = path.resolve(path.dirname(file), specifier)
      if (harnesses.has(target)) continue
      if (target.startsWith(`${testDirectory}${path.sep}`)) {
        check(target, testDirectory)
        continue
      }
    } else if (isPackageAllowed(specifier)) {
      continue
    }
    const line = source.slice(0, literal.start).split("\n").length
    problems.push(`${path.relative(root, file)}:${line}: imports ${specifier}`)
  }
}

for (const entry of blackBoxTests) {
  const absolute = path.join(root, entry)
  const testDirectory = statSync(absolute).isDirectory() ? absolute : path.dirname(absolute)
  for (const file of filesUnder(absolute)) check(file, testDirectory)
}

if (problems.length > 0) {
  console.error(`Black-box tests may only reach the product from outside:\n${problems.join("\n")}`)
  process.exit(1)
}
console.log(`test boundary: ${checked.size} files import no product internals`)
