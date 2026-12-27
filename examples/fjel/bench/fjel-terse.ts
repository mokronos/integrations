/** fjel with the help many internal tools have: names of commands and flags, and nothing about what they mean. */
import path from "node:path"

const run = Bun.spawnSync([path.join(path.dirname(process.execPath), "fjel"), ...process.argv.slice(2)], {
  env: process.env
})

const terse = (help: string): string => {
  const kept: Array<string> = []
  let section = ""
  for (const line of help.split("\n")) {
    if (/^[A-Z ]+$/.test(line)) section = line
    if (["DESCRIPTION", "EXAMPLES", "GLOBAL FLAGS"].includes(section)) continue
    kept.push(/^ {2}\S/.test(line) && section !== "ERROR" ? (/^ {2}.*?(?= {2,}\S|$)/.exec(line)?.[0] ?? line) : line)
  }
  return kept.join("\n")
}

const shown = (stream: Buffer): string =>
  /^USAGE$/m.test(stream.toString()) ? terse(stream.toString()) : stream.toString()

process.stdout.write(shown(run.stdout))
process.stderr.write(shown(run.stderr))
process.exitCode = run.exitCode
