import { describe, expect, test } from "@effect/vitest"
import { Schema } from "effect"
import { aliasForConnection, ConnectionName, IntegrationSlug, SubjectId } from "../src/domain.ts"
import type { ConnectionRef } from "../src/domain.ts"

const org = (integration: string, name: string): ConnectionRef => ({
  owner: "org",
  integration: IntegrationSlug.make(integration),
  name: ConnectionName.make(name)
})

const own = (integration: string, name: string): ConnectionRef => ({
  owner: "user",
  integration: IntegrationSlug.make(integration),
  name: ConnectionName.make(name)
})

const user = (subject: string, integration: string, name: string): ConnectionRef => ({
  owner: "user",
  subject: SubjectId.make(subject),
  integration: IntegrationSlug.make(integration),
  name: ConnectionName.make(name)
})

describe("naming a connection", () => {
  test("is the bare service for its only account", () => {
    expect(String(aliasForConnection(org("mcp_linear_app", "default")))).toBe("mcp_linear_app")
  })

  test("marks a shared account and leaves the caller's own unmarked", () => {
    expect(String(aliasForConnection(own("linear", "work")))).toBe("linear__work")
    expect(String(aliasForConnection(org("linear", "work")))).toBe("shared__linear__work")
    expect(String(aliasForConnection(user("sebastian", "linear", "work")))).toBe("user__sebastian__linear__work")
  })

  test("carries an underscore or a hyphen inside a part through as itself", () => {
    expect(String(aliasForConnection(own("github-mcp", "client_x")))).toBe("github-mcp__client_x")
  })

  test("escapes a subject, because an identity provider chose it", () => {
    expect(String(aliasForConnection(user("local-operator", "linear", "work")))).toBe(
      "user__local_2doperator__linear__work"
    )
    // An escaped leading byte merges with the joiner. No part can ever *end*
    // in an underscore, and the subject is the only part that can begin with
    // one, so the longer run still marks exactly one boundary.
    expect(String(aliasForConnection(user("A1", "linear", "work")))).toBe("user___411__linear__work")
  })

  test("refuses a part that could grow the joiner", () => {
    for (const part of ["a__b", "_a", "a_", "a--b", "a-_b"]) {
      expect(() => IntegrationSlug.make(part)).toThrow()
      expect(() => ConnectionName.make(part)).toThrow()
    }
  })

  test("never lets two connections share an alias", () => {
    const chars = ["a", "1", "_", "-", "A"]
    const grow = (prefix: string, depth: number, out: Array<string>): Array<string> => {
      if (prefix.length > 0) out.push(prefix)
      if (depth === 0) return out
      for (const character of chars) grow(prefix + character, depth - 1, out)
      return out
    }
    const candidates = grow("", 3, [])
    const slugs = [...candidates, "default", "private", "shared", "user"].filter((value) =>
      Schema.is(IntegrationSlug)(value)
    )
    const subjects = candidates.filter((value) => Schema.is(SubjectId)(value))
    const shortSlugs = slugs.filter((value) => value.length <= 2 || value === "default")
    expect(slugs.length).toBeGreaterThan(20)

    const owners = new Map<string, string>()
    const claim = (reference: ConnectionRef) => {
      const alias = String(aliasForConnection(reference))
      const key = JSON.stringify(reference)
      expect(owners.get(alias) ?? key).toBe(key)
      owners.set(alias, key)
    }

    for (const integration of slugs) {
      for (const name of slugs) {
        claim(org(integration, name))
        claim(own(integration, name))
      }
    }
    for (const subject of subjects) {
      for (const integration of shortSlugs) {
        for (const name of shortSlugs) claim(user(subject, integration, name))
      }
    }
  })
})
