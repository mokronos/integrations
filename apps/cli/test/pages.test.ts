import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import { whenPresent } from "@integragents/contracts"
import { nextPage, Paging } from "../src/pages.ts"

describe("asking a tool for its next page", () => {
  const byCursor = Paging.make("after=pageInfo.endCursor")
  const byNumber = Paging.make("page")

  it("passes the cursor on until the result has none, or gives the same one again", () => {
    const next = (endCursor: string | null, after?: string) =>
      nextPage(byCursor, { repo: "cli", ...whenPresent("after", after) }, { pageInfo: { endCursor } }, undefined)

    expect(next("b", "a")).toEqual(Option.some({ repo: "cli", after: "b" }))
    expect(next("a", "a")).toEqual(Option.none())
    expect(next(null, "a")).toEqual(Option.none())
    expect(next("", "a")).toEqual(Option.none())
    expect(nextPage(byCursor, {}, { items: [] }, undefined)).toEqual(Option.none())
  })

  it("finds the cursor from the top of what `i` prints as well as from the result", () => {
    const printed = Paging.make("cursor=result.next")

    expect(nextPage(printed, {}, { next: "b" }, undefined)).toEqual(Option.some({ cursor: "b" }))
    expect(nextPage(printed, {}, { next: "b", has_more: false }, undefined)).toEqual(Option.none())
    expect(nextPage(printed, {}, { next: "outer", result: { next: "own" } }, undefined)).toEqual(
      Option.some({ cursor: "own" })
    )
  })

  it("believes a result that says there is no next page, even when it still carries a cursor", () => {
    const next = (pageInfo: Record<string, string | boolean>) => nextPage(byCursor, {}, { pageInfo }, undefined)

    expect(next({ endCursor: "b", hasNextPage: true })).toEqual(Option.some({ after: "b" }))
    expect(next({ endCursor: "b", hasNextPage: false })).toEqual(Option.none())
    expect(nextPage(Paging.make("cursor=next"), {}, { next: "b", has_more: false }, undefined)).toEqual(Option.none())
  })

  it("counts up until a page is empty, or a tool that has no such argument repeats itself", () => {
    const first = { total: 2, items: [{ id: 1 }] }

    expect(nextPage(byNumber, { q: "x" }, first, undefined)).toEqual(Option.some({ q: "x", page: 2 }))
    expect(nextPage(byNumber, { page: 7 }, first, undefined)).toEqual(Option.some({ page: 8 }))
    expect(nextPage(byNumber, { page: 2 }, { total: 2, items: [] }, first)).toEqual(Option.none())
    expect(nextPage(byNumber, { page: 2 }, first, first)).toEqual(Option.none())
  })
})
