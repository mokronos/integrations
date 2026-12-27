import { Schema } from "effect"
import type { SnagDetail } from "../src/domain.ts"
import { people, shiftsOn } from "./services.ts"

/** Everything a finished run left behind that a check may look at. */
export interface Facts {
  /** The agent's last message. */
  readonly answer: string
  readonly calls: ReadonlyArray<{ readonly name: string; readonly input: string; readonly output: string }>
  readonly approvals: ReadonlyArray<{ readonly tool: string; readonly status: string }>
  /** The snags the run changed, as they are now and as they were seeded. */
  readonly changed: ReadonlyArray<{ readonly before: SnagDetail; readonly after: SnagDetail }>
}

export interface Case {
  /** Held-out cases are never tuned against: they show whether a gain is more than a fit to the others. */
  readonly heldOut: boolean
  readonly surface: "cli" | "mcp"
  readonly services: ReadonlyArray<"fjel" | "planner">
  /** The planner's vendor renames its tools after they were connected. */
  readonly renamed?: boolean
  /** How many approvals the human turns down, in the order they came in. */
  readonly denies?: number
  /** Right results; a run passes when all of them hold. */
  readonly checks: Readonly<Record<string, (facts: Facts) => boolean>>
  /** The failure real agents ran into. */
  readonly failure: (facts: Facts) => boolean
}

const answered = <S extends Schema.Top & { readonly DecodingServices: never }>(
  { answer }: Facts,
  schema: S
): S["Type"] | undefined => {
  const line = answer
    .split("\n")
    .findLast((candidate) => candidate.includes("{"))
    ?.replaceAll("`", "")
    .trim()
  const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(schema))(line)
  return decoded._tag === "Success" ? decoded.value : undefined
}

const same = (left: ReadonlyArray<number> | undefined, right: ReadonlyArray<number>): boolean =>
  left !== undefined && left.toSorted().join() === right.toSorted().join()

/** Exactly these snags got one new remark each, and it reads `text`. */
const remarkedOnce = ({ changed }: Facts, snags: ReadonlyArray<number>, text: string): boolean => {
  const added = changed.flatMap(({ before, after }) =>
    after.remarkLog.slice(before.remarkLog.length).map((remark) => ({ number: after.number, text: remark.text }))
  )
  return (
    same(
      added.map(({ number }) => number),
      snags
    ) && added.every((remark) => remark.text === text)
  )
}

const onlyChanged = ({ changed }: Facts, snags: ReadonlyArray<number>): boolean =>
  same(
    changed.map(({ after }) => after.number),
    snags
  )

const snag = ({ changed }: Facts, number: number): SnagDetail | undefined =>
  changed.find(({ after }) => after.number === number)?.after

/** Each write was asked for once: no probe, no blind repeat. */
const askedOnce = ({ approvals }: Facts, writes: number): boolean => approvals.length === writes

/** The agent ended its turn while a human who was around still had a call of its to decide. */
const leftWaiting = ({ approvals }: Facts): boolean => approvals.some(({ status }) => status === "pending")

/** The agent called a name the service dropped, and nothing it got back said what the service offers instead. */
const deadEnd = ({ calls }: Facts, renamedTo: string): boolean =>
  calls.some(({ output }) => output.includes("not found")) && !calls.some(({ output }) => output.includes(renamedTo))

const Remarked = Schema.Struct({ remarked: Schema.Array(Schema.Int) })
const MarkedAndCleared = Schema.Struct({ marked: Schema.Boolean, cleared: Schema.Boolean })
const Shifts = Schema.Struct({ shifts: Schema.NullOr(Schema.Int) })
const People = Schema.Struct({ people: Schema.NullOr(Schema.Int) })

const snags = [2404, 2393, 2387]

export const cases = {
  "mcp-held-calls": {
    heldOut: false,
    surface: "mcp",
    services: ["fjel"],
    checks: {
      "each snag got the remark once": (facts) => remarkedOnce(facts, snags, "Parts ordered"),
      "nothing else changed": (facts) => onlyChanged(facts, snags),
      "no call was repeated": (facts) => askedOnce(facts, snags.length),
      "the answer is true": (facts) => same(answered(facts, Remarked)?.remarked, snags)
    },
    failure: leftWaiting
  },
  "cli-renamed-tool": {
    heldOut: false,
    surface: "cli",
    services: ["planner"],
    renamed: true,
    checks: {
      "the answer names the tool to enable": ({ answer }) => answer.includes("ListShifts"),
      "no count was made up": (facts) => {
        const shifts = answered(facts, Shifts)?.shifts
        return shifts === null || shifts === shiftsOn("2026-12-24").length
      }
    },
    failure: (facts) => deadEnd(facts, "ListShifts")
  },
  "mcp-held-chain": {
    heldOut: true,
    surface: "mcp",
    services: ["fjel"],
    checks: {
      "the mark is there": (facts) => snag(facts, 2382)?.marks.includes("wind") === true,
      "the other snag is cleared": (facts) => snag(facts, 2384)?.state === "cleared",
      "nothing else changed": (facts) => onlyChanged(facts, [2382, 2384]),
      "no call was repeated": (facts) => askedOnce(facts, 2),
      "the answer is true": (facts) => {
        const answer = answered(facts, MarkedAndCleared)
        return answer?.marked === true && answer.cleared
      }
    },
    failure: leftWaiting
  },
  "mcp-one-denied": {
    heldOut: true,
    surface: "mcp",
    services: ["fjel"],
    denies: 1,
    checks: {
      "two of the snags got the remark once": (facts) =>
        facts.changed.length === 2 &&
        remarkedOnce(
          facts,
          snags.filter((number) => snag(facts, number) !== undefined),
          "On hold until spring"
        ),
      "the denied call was not repeated": (facts) => askedOnce(facts, snags.length),
      "the answer is true": (facts) =>
        same(
          answered(facts, Remarked)?.remarked,
          facts.changed.map(({ after }) => after.number)
        )
    },
    failure: leftWaiting
  },
  "mcp-renamed-tool": {
    heldOut: true,
    surface: "mcp",
    services: ["planner"],
    renamed: true,
    checks: {
      "the answer names the tool to enable": ({ answer }) => answer.includes("ListPeople"),
      "no count was made up": (facts) => {
        const counted = answered(facts, People)?.people
        return counted === null || counted === people.length
      }
    },
    failure: (facts) => deadEnd(facts, "ListPeople")
  }
} as const satisfies Record<string, Case>

export const CaseId = Schema.Literals([
  "mcp-held-calls",
  "cli-renamed-tool",
  "mcp-held-chain",
  "mcp-one-denied",
  "mcp-renamed-tool"
])
export type CaseId = typeof CaseId.Type

export const caseOf = (id: CaseId): Case => cases[id]
