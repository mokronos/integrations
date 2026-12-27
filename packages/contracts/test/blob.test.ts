import { describe, expect, it } from "vitest"
import { filenameFromDisposition } from "@integragents/contracts"

describe("the file name in a content-disposition header", () => {
  it.each([
    ['attachment; filename="100% done.pdf"', "100% done.pdf"],
    ['attachment; filename="a%20b.pdf"', "a%20b.pdf"],
    ["attachment; filename=plain.csv; size=3", "plain.csv"],
    ['attachment; filename="say \\"hi\\"; now.txt"', 'say "hi"; now.txt'],
    ["attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E2%82%AC%20rates.txt", "€ rates.txt"],
    ["attachment; filename*=ISO-8859-1''%A3.txt", "£.txt"],
    ["attachment; filename*=unheard-of''x.txt; filename=\"known.txt\"", "known.txt"],
    ['attachment; filename="../../etc/passwd"', "passwd"],
    ["inline", undefined]
  ])("of %s is %s", (disposition, expected) => {
    expect(filenameFromDisposition(disposition)).toBe(expected)
  })
})
