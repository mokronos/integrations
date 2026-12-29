import { describe, expect, it } from "@effect/vitest"
import { serviceLabel, serviceName, slugify } from "@integragents/contracts"
import { Option } from "effect"

describe("naming a service after its host", () => {
  it.each([
    ["reads past the front door", "mcp.linear.app", "linear"],
    ["reads past the front door", "api.github.com", "github"],
    ["reads past the front door", "www.notion.com", "notion"],
    ["keeps a specific label rather than the registrable one", "gmailmcp.googleapis.com", "gmailmcp"],
    ["does not mistake a compound suffix for a name", "mcp.example.co.uk", "example"],
    ["does not mistake a compound suffix for a name", "tools.acme.com.au", "acme"],
    ["leaves alone a host with nothing to strip", "localhost", "localhost"],
    ["leaves alone a host with nothing to strip", "127.0.0.1", "127.0.0.1"],
    ["leaves alone a host with nothing to strip", "linear.app", "linear"],
    ["falls back to the front door when that is all there is", "api.com", "api"]
  ])("%s: %s", (_, host, label) => {
    expect(serviceLabel(host)).toBe(label)
  })

  it("shows a person a capitalised word and addresses it in lower case", () => {
    expect(serviceName("mcp.linear.app")).toBe("Linear")
    expect(Option.getOrElse(slugify(serviceName("mcp.linear.app")), () => "")).toBe("linear")
  })
})
