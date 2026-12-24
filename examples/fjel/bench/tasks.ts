import { Option, Schema } from "effect"
import { seed } from "../src/seed.ts"
import { cluster, postgresUrl } from "./endpoints.ts"

export const Mode = Schema.Literals(["native", "search", "cli", "code", "gateway", "gateway-search", "gateway-code"])
export type Mode = typeof Mode.Type

export const TaskId = Schema.Literals([
  "github-month",
  "postgres-month",
  "kubernetes-broken",
  "fjel-month",
  "fjel-brakes"
])
export type TaskId = typeof TaskId.Type

const MonthReport = Schema.Struct({
  total: Schema.Int,
  tags: Schema.Record(Schema.String, Schema.Int),
  top: Schema.Array(Schema.Int)
})
type MonthReport = typeof MonthReport.Type

const BrakeReport = Schema.Array(
  Schema.Struct({ cabin: Schema.String, unfinished: Schema.Int, missing: Schema.Array(Schema.String) })
)
type BrakeReport = typeof BrakeReport.Type

const GithubIssues = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      commentsCount: Schema.Int,
      labels: Schema.Array(Schema.Struct({ name: Schema.String }))
    })
  )
)

interface Item {
  readonly number: number
  readonly tags: ReadonlyArray<string>
  readonly replies: number
}

const monthReport = (items: ReadonlyArray<Item>): MonthReport => {
  const counts = new Map<string, number>()
  for (const tag of items.flatMap((item) => item.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return {
    total: items.length,
    tags: Object.fromEntries([...counts].toSorted((left, right) => right[1] - left[1]).slice(0, 5)),
    top: items
      .toSorted((left, right) => right.replies - left.replies)
      .slice(0, 3)
      .map((item) => item.number)
  }
}

const githubMonth = (): MonthReport => {
  const search = Bun.spawnSync([
    "gh",
    "search",
    "issues",
    "--repo=cli/cli",
    "--created=2026-10-01..2026-10-31",
    "--limit=1000",
    "--json=number,labels,commentsCount"
  ])
  return monthReport(
    Schema.decodeUnknownSync(GithubIssues)(search.stdout.toString()).map((issue) => ({
      number: issue.number,
      tags: issue.labels.map((label) => label.name),
      replies: issue.commentsCount
    }))
  )
}

const fjelMonth = (): MonthReport =>
  monthReport(
    seed.snags
      .filter((snag) => snag.raisedAt.startsWith("2026-10"))
      .map((snag) => ({ number: snag.number, tags: snag.marks, replies: snag.remarks }))
  )

const fjelBrakes = (): BrakeReport => {
  const latest = new Map(
    seed.inspections.filter(({ kind }) => kind === "brake").map((inspection) => [inspection.cabin, inspection])
  )
  const soldOut = new Set(seed.parts.filter((part) => part.stock === 0).map((part) => part.sku))
  return [...latest.values()]
    .filter((inspection) => inspection.result === "fail")
    .map(({ cabin }) => {
      const unfinished = seed.snags.filter((snag) => snag.cabin === cabin && snag.state !== "cleared")
      const missing = new Set(unfinished.flatMap((snag) => snag.awaiting).filter((sku) => soldOut.has(sku)))
      return { cabin, unfinished: unfinished.length, missing: [...missing] }
    })
}

const SalesReport = Schema.Struct({ orders: Schema.Int, netCents: Schema.Int, top: Schema.Array(Schema.Int) })
type SalesReport = typeof SalesReport.Type

const BrokenReport = Schema.Array(
  Schema.Struct({ namespace: Schema.String, deployment: Schema.String, missing: Schema.Int, image: Schema.String })
)
type BrokenReport = typeof BrokenReport.Type

const postgresMonth = (): SalesReport => {
  const query = `
    with net as (
      select o.customer_id,
             (select sum(quantity * unit_price_cents) from order_lines where order_id = o.id)
               - coalesce((select sum(amount_cents) from refunds where order_id = o.id), 0) as cents
        from orders o
       where o.placed_at >= '2026-10-01Z' and o.placed_at < '2026-11-01Z' and o.status <> 'cancelled'
    )
    select json_build_object(
      'orders', (select count(*) from net),
      'netCents', (select sum(cents) from net),
      'top', (select json_agg(customer_id) from
               (select customer_id from net group by 1 order by sum(cents) desc limit 3) as best))`
  return Schema.decodeUnknownSync(Schema.fromJsonString(SalesReport))(
    Bun.spawnSync(["psql", postgresUrl, "-tA", "-c", query]).stdout.toString()
  )
}

const Deployments = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        metadata: Schema.Struct({ name: Schema.String, namespace: Schema.String }),
        spec: Schema.Struct({
          replicas: Schema.Int,
          template: Schema.Struct({
            spec: Schema.Struct({ containers: Schema.Array(Schema.Struct({ image: Schema.String })) })
          })
        }),
        status: Schema.Struct({ readyReplicas: Schema.optionalKey(Schema.Int) })
      })
    )
  })
)

const kubernetesBroken = (): BrokenReport =>
  Schema.decodeUnknownSync(Deployments)(
    Bun.spawnSync(["kubectl", "-s", cluster, "get", "deployments", "-A", "-o", "json"]).stdout.toString()
  )
    .items.map(({ metadata, spec, status }) => ({
      namespace: metadata.namespace,
      deployment: metadata.name,
      missing: spec.replicas - (status.readyReplicas ?? 0),
      image: spec.template.spec.containers[0]?.image ?? ""
    }))
    .filter(({ missing }) => missing > 0)

const canonicalSales = (report: SalesReport): string => JSON.stringify([report.orders, report.netCents, report.top])

const canonicalBroken = (report: BrokenReport): string =>
  JSON.stringify(report.map((row) => `${row.namespace}/${row.deployment} ${row.missing} ${row.image}`).toSorted())

const canonicalMonth = (report: MonthReport): string =>
  JSON.stringify([report.total, Object.entries(report.tags).toSorted(), report.top.toSorted()])

const canonicalBrakes = (report: BrakeReport): string =>
  JSON.stringify(
    report
      .map((row) => [row.cabin, row.unfinished, row.missing.toSorted()])
      .toSorted((left, right) => String(left[0]).localeCompare(String(right[0])))
  )

const lastJsonLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.replaceAll("`", "").trim())
    .findLast((line) => /^[[{]/.test(line)) ?? ""

const grader =
  <A>(schema: Schema.Codec<A, A>, canonical: (report: A) => string, truth: () => A) =>
  () => {
    const expected = canonical(truth())
    const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema))
    return (answer: string): boolean =>
      Option.exists(decode(lastJsonLine(answer)), (report) => canonical(report) === expected)
  }

const monthAnswer = 'End with one JSON line: {"total":0,"tags":{"name":0},"top":[0]}'

export interface Task {
  readonly tool: "github" | "postgres" | "kubernetes" | "fjel"
  readonly ask: string
  /** Works out the right answer, then grades answers against it. */
  readonly grader: () => (answer: string) => boolean
}

export const tasks = {
  "github-month": {
    tool: "github",
    ask:
      "Look at every issue (not pull requests) in the repo cli/cli created from 2026-10-01 to 2026-10-31 inclusive, " +
      "open or closed. Report the total, the 5 most common labels with their counts, and the numbers of the 3 issues " +
      `with the most comments. Be exact, do not sample. ${monthAnswer}`,
    grader: grader(MonthReport, canonicalMonth, githubMonth)
  },
  "postgres-month": {
    tool: "postgres",
    ask:
      "Our shop runs on a Postgres database. Look at the orders placed from 2026-10-01 to 2026-10-31 inclusive (UTC) " +
      "that were not cancelled. Report how many there are, what they brought in net in cents (their lines minus every " +
      "refund on them), and the ids of the 3 customers with the highest net, highest first. Be exact. " +
      'End with one JSON line: {"orders":0,"netCents":0,"top":[0]}',
    grader: grader(SalesReport, canonicalSales, postgresMonth)
  },
  "kubernetes-broken": {
    tool: "kubernetes",
    ask:
      "Find every deployment in our Kubernetes cluster, in any namespace, that has fewer ready replicas than it asks " +
      "for. For each, report its namespace, name, how many replicas are missing, and its container image. Be exact. " +
      'End with one JSON line: [{"namespace":"","deployment":"","missing":0,"image":""}]',
    grader: grader(BrokenReport, canonicalBroken, kubernetesBroken)
  },
  "fjel-month": {
    tool: "fjel",
    ask:
      "Look at every snag in fjel, our maintenance system, raised from 2026-10-01 to 2026-10-31 inclusive, " +
      "in any state. Report the total, the 5 most common marks with their counts, and the numbers of the 3 snags " +
      `with the most remarks. Be exact, do not sample. ${monthAnswer}`,
    grader: grader(MonthReport, canonicalMonth, fjelMonth)
  },
  "fjel-brakes": {
    tool: "fjel",
    ask:
      "In fjel, our maintenance system, find every cabin whose most recent brake inspection failed. For each, count " +
      "its snags that are not cleared yet, and list the SKUs those snags await that have no stock left. Be exact. " +
      'End with one JSON line: [{"cabin":"C-000","unfinished":0,"missing":["SKU"]}]',
    grader: grader(BrakeReport, canonicalBrakes, fjelBrakes)
  }
} satisfies Record<TaskId, Task>

const command = { github: "gh", postgres: "psql", kubernetes: "kubectl", fjel: "fjel" } as const

export const promptFor = (task: Task, mode: Mode): string => {
  switch (mode) {
    case "native":
    case "search":
    case "code":
      return `${task.ask} Get the data only through the ${task.tool} MCP tools.`
    case "cli":
      return `${task.ask} Get the data only through the ${command[task.tool]} command line tool.`
    case "gateway":
      return `${task.ask} Get the data only through the ${task.tool} integration, with the i command line tool.`
    case "gateway-search":
    case "gateway-code":
      return `${task.ask} Get the data only through the ${task.tool} integration, with the integrations MCP server's tools.`
  }
}
