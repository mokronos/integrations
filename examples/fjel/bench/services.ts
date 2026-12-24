/**
 * Serves what the Postgres and Kubernetes tasks ask about, until it is stopped:
 *
 *   bun run bench/services.ts
 *
 * A Postgres shop database behind DBHub, and a cluster of pretend nodes (kwok) behind the Kubernetes MCP server.
 * Needs docker and kubectl. The records are the same on every machine.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { cluster, postgresUrl, serverUrls } from "./endpoints.ts"

const day = 24 * 60 * 60 * 1000

const shop = (): string => {
  const customers = Array.from({ length: 240 }, (_, index) => `(${index + 1}, 'Customer ${index + 1}')`)
  const products = Array.from({ length: 60 }, (_, index) => `(${index + 1}, 'Product ${index + 1}')`)
  const statuses = ["paid", "shipped", "delivered", "delivered", "cancelled"]
  const orders: Array<string> = []
  const lines: Array<string> = []
  const refunds: Array<string> = []
  for (let id = 1; id <= 6000; id += 1) {
    const mixed = Math.imul(id, 2_654_435_761) >>> 0
    const placed = new Date(Date.UTC(2026, 6, 1) + ((mixed % 153) * day + ((mixed >>> 8) % 24) * 3_600_000))
    const customer = 1 + Math.floor(((mixed >>> 4) % 1000) ** 2 / 4167)
    orders.push(`(${id}, ${customer}, '${placed.toISOString()}', '${statuses[(mixed >>> 12) % statuses.length]}')`)
    for (let line = 0; line <= (mixed >>> 16) % 4; line += 1) {
      const product = 1 + (((mixed >>> 3) + line * 17) % 60)
      lines.push(`(${id}, ${product}, ${1 + ((mixed >>> (line + 5)) % 3)}, ${499 + product * 137})`)
    }
    for (let part = 0; part < [0, 0, 0, 0, 0, 1, 2][(mixed >>> 20) % 7]!; part += 1) {
      refunds.push(`(${id}, ${250 + (mixed % 200) + part}, '${new Date(placed.getTime() + 9 * day).toISOString()}')`)
    }
  }
  return `
    create table customers (id int primary key, name text not null);
    create table products (id int primary key, name text not null);
    create table orders (id int primary key, customer_id int not null references customers, placed_at timestamptz not null, status text not null);
    create table order_lines (order_id int not null references orders, product_id int not null references products, quantity int not null, unit_price_cents int not null);
    create table refunds (order_id int not null references orders, amount_cents int not null, refunded_at timestamptz not null);
    insert into customers values ${customers.join()};
    insert into products values ${products.join()};
    insert into orders values ${orders.join()};
    insert into order_lines values ${lines.join()};
    insert into refunds values ${refunds.join()};
    alter database shop set timezone to 'UTC';`
}

const workloads = () => {
  const namespaces = ["billing", "checkout", "identity", "logistics", "media", "platform", "reporting", "search"]
  const nodes = Array.from({ length: 12 }, (_, index) => ({
    apiVersion: "v1",
    kind: "Node",
    metadata: {
      name: `node-${index}`,
      labels: { pool: index < 9 ? "general" : "memory", type: "kwok" },
      annotations: { "kwok.x-k8s.io/node": "fake" }
    },
    status: {
      allocatable: { cpu: "32", memory: "256Gi", pods: "110" },
      capacity: { cpu: "32", memory: "256Gi", pods: "110" }
    }
  }))
  const deployments = Array.from({ length: 56 }, (_, index) => {
    const name = `${["api", "worker", "cache", "sync", "export", "web", "cron"][index % 7]}-${index}`
    const pool = index % 8 === 3 ? "gpu" : index % 5 === 0 ? "memory" : "general"
    return {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name, namespace: namespaces[Math.floor(index / 7)] },
      spec: {
        replicas: 1 + (Math.floor(index / 3) % 4),
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name } },
          spec: {
            nodeSelector: { pool },
            containers: [{ name: "main", image: `registry.example/${name}:1.${index % 9}.${(index * 7) % 10}` }]
          }
        }
      }
    }
  })
  const pods = (chosen: typeof deployments) => chosen.reduce((sum, { spec }) => sum + spec.replicas, 0)
  const unplaceable = deployments.filter(({ spec }) => spec.template.spec.nodeSelector.pool === "gpu")
  return {
    manifest: {
      apiVersion: "v1",
      kind: "List",
      items: [
        ...nodes,
        ...namespaces.map((name) => ({ apiVersion: "v1", kind: "Namespace", metadata: { name } })),
        ...deployments
      ]
    },
    settled: { Pending: pods(unplaceable), Running: pods(deployments) - pods(unplaceable) }
  }
}

const run = (command: ReadonlyArray<string>, stdin = ""): string => {
  const result = Bun.spawnSync([...command], { stdin: Buffer.from(stdin) })
  if (result.exitCode !== 0)
    throw new Error(`${command.slice(0, 3).join(" ")}: ${result.stderr.toString().slice(0, 600)}`)
  return result.stdout.toString()
}

const until = async (what: string, holds: () => boolean): Promise<void> => {
  const deadline = Date.now() + 90_000
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(500)
  }
}

const works = (command: ReadonlyArray<string>): boolean => Bun.spawnSync([...command]).exitCode === 0

const portOf = (url: string): string => new URL(url).port
const scratch = mkdtempSync(path.join(tmpdir(), "bench-services."))
const containers = ["fjel-bench-postgres", "fjel-bench-kubernetes"] as const
const servers: Array<Bun.Subprocess> = []

const stop = () => {
  for (const server of servers) server.kill()
  Bun.spawnSync(["docker", "rm", "-f", ...containers])
  rmSync(scratch, { recursive: true, force: true })
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stop()
    process.exit(0)
  })
}

const container = (name: string, publish: string, ...rest: ReadonlyArray<string>) =>
  run(["docker", "run", "--rm", "-d", "--name", name, "-p", `127.0.0.1:${publish}`, ...rest])

const postgres = async () => {
  container(
    containers[0],
    `${portOf(postgresUrl)}:5432`,
    "-e",
    "POSTGRES_PASSWORD=bench",
    "-e",
    "POSTGRES_DB=shop",
    "postgres:17"
  )
  // The image starts Postgres once to set it up; only the start after that listens on TCP.
  await until("Postgres", () => works(["psql", postgresUrl, "-c", "select 1"]))
  run(["psql", postgresUrl, "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], shop())
  const config = path.join(scratch, "dbhub.toml")
  writeFileSync(
    config,
    `[[sources]]\nid = "shop"\ndsn = "${postgresUrl}?sslmode=disable"\n\n[[tools]]\nname = "execute_sql"\nsource = "shop"\nreadonly = true\n\n` +
      `[[tools]]\nname = "search_objects"\nsource = "shop"\n`
  )
  servers.push(
    Bun.spawn(
      [
        "bunx",
        "@bytebase/dbhub@2.4.0",
        "--transport",
        "http",
        "--host",
        "127.0.0.1",
        "--port",
        portOf(serverUrls.postgres),
        "--config",
        config
      ],
      { stdout: "ignore", stderr: "inherit" }
    )
  )
}

const kubernetes = async () => {
  container(containers[1], `${portOf(cluster)}:8080`, "registry.k8s.io/kwok/cluster:v0.7.0-k8s.v1.33.0")
  const kubectl = ["kubectl", "-s", cluster]
  await until("Kubernetes", () => works([...kubectl, "get", "serviceaccount", "default"]))
  const { manifest, settled } = workloads()
  run([...kubectl, "apply", "-f", "-"], JSON.stringify(manifest))
  await until("the rollouts", () => {
    const phases = run([...kubectl, "get", "pods", "-A", "-o", "jsonpath={.items[*].status.phase}"]).split(" ")
    return Object.entries(settled).every(([phase, count]) => phases.filter((seen) => seen === phase).length === count)
  })
  const kubeconfig = path.join(scratch, "kubeconfig")
  run(["kubectl", "config", "--kubeconfig", kubeconfig, "set-cluster", "bench", `--server=${cluster}`])
  run(["kubectl", "config", "--kubeconfig", kubeconfig, "set-context", "bench", "--cluster=bench"])
  run(["kubectl", "config", "--kubeconfig", kubeconfig, "use-context", "bench"])
  const config = path.join(scratch, "kubernetes.toml")
  writeFileSync(config, `port = "${portOf(serverUrls.kubernetes)}"\nkubeconfig = "${kubeconfig}"\nread_only = true\n`)
  servers.push(
    Bun.spawn(["bunx", "kubernetes-mcp-server@0.2.0", "--config", config], { stdout: "ignore", stderr: "inherit" })
  )
}

try {
  await Promise.all([postgres(), kubernetes()])
} catch (cause) {
  stop()
  throw cause
}
console.log(`Postgres     ${serverUrls.postgres}\nKubernetes   ${serverUrls.kubernetes}`)
await Promise.race(servers.map((server) => server.exited))
stop()
