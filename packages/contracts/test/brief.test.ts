import { describe, expect, it } from "@effect/vitest"
import { briefTool, briefTools, outlineSchema, summarize } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

const object = (properties: Record<string, Json>): Json => ({ type: "object", properties })

describe("outlining a result schema", () => {
  it("names the fields a script reaches for and which of them can be null", () => {
    const schema = object({
      total: { type: "integer" },
      items: {
        type: ["null", "array"],
        items: object({ id: { type: "string" }, cabin: { anyOf: [{ type: "string" }, { type: "null" }] } })
      },
      counts: { type: "object", additionalProperties: object({ open: { type: "integer" } }) }
    })
    expect(outlineSchema(schema)).toBe("{total,items?:[{id,cabin?}],counts:{<key>:{open}}}")
  })

  it("marks the fields a schema leaves out of the ones it requires", () => {
    const issue: Json = {
      type: "object",
      properties: { id: { type: "string" }, labels: { type: "array", items: { type: "string" } } },
      required: ["id"]
    }
    expect(outlineSchema(issue)).toBe("{id,labels?:[]}")
  })

  it("follows definitions, including one that contains itself", () => {
    const node = object({ name: { type: "string" }, parent: { $ref: "#/$defs/a~1node" } })
    expect(outlineSchema({ $ref: "#/$defs/a~1node", $defs: { "a/node": node } })).toBe(
      "{name,parent:{name,parent:{name,parent:{…}}}}"
    )
  })

  it("stops at a definition that contains itself through a list or a union", () => {
    const value: Json = { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/value" } }] }
    const schema = { type: "object", properties: { data: { $ref: "#/$defs/value" } }, $defs: { value } }
    expect(outlineSchema(schema)).toBe("{data:[…]}")
  })

  it("combines allOf and shows every shape of a union", () => {
    const schema = object({
      merged: { allOf: [object({ a: {} }), object({ b: {} })] },
      either: { oneOf: [object({ c: {} }), object({ d: {} }), { type: "null" }] }
    })
    expect(outlineSchema(schema)).toBe("{merged:{a,b},either?:{c}|{d}}")
  })

  it("drops the deepest levels of a schema too long to show whole", () => {
    const wide = (inner: Json): Json =>
      object(Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field${index}`, inner])))
    const outline = outlineSchema(wide(wide(object({ leaf: {} }))))
    expect(outline.length).toBeLessThan(1500)
    expect(outline).toContain("field29:{…}")
  })

  it("names the type of a result without fields", () => {
    expect(outlineSchema({ type: "string" })).toBe("string")
  })
})

describe("summarizing a description", () => {
  it("keeps the first sentence and does not stop at an abbreviation", () => {
    expect(summarize("Find issues, e.g. Bugs or tasks. Use this when\nnothing else fits.")).toBe(
      "Find issues, e.g. Bugs or tasks."
    )
    expect(summarize("Reads v1.2 records\n\nLong explanation")).toBe("Reads v1.2 records")
  })
})

describe("listing tools", () => {
  const tool = (alias: string, name: string, decision: "allow" | "require_approval") => ({
    alias,
    tool: name,
    connection: { name: alias },
    decision,
    description: `Does ${name}. More about it.`
  })

  it("groups them by connection and keeps those a human approves apart", () => {
    const tools = [
      tool("home", "read", "allow"),
      tool("home", "write", "require_approval"),
      tool("work", "read", "allow")
    ]
    expect(briefTools(tools, true)).toEqual([
      { alias: "home", connection: "home", tools: { read: "Does read." }, needsApproval: { write: "Does write." } },
      { alias: "work", connection: "work", tools: { read: "Does read." } }
    ])
    expect(briefTools(tools, false)[0]).toMatchObject({ tools: ["read"], needsApproval: ["write"] })
  })

  it("says that a tool waits for a human only when it does", () => {
    expect(briefTool(tool("home", "write", "require_approval"))).toHaveProperty("needsApproval", true)
    expect(briefTool(tool("home", "read", "allow"))).not.toHaveProperty("needsApproval")
  })
})
