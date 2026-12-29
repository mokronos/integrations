# @integragents/contracts

The shared vocabulary and wire contracts every component of this system agrees
on. Depends on `effect` and nothing else, so a browser or a published client can
decode a gateway response without acquiring the host's dependency graph.

| Module                   | Holds                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `vocabulary.ts`          | The branded identifiers: `IntegrationSlug`, `ConnectionName`, `ToolName`, `ConnectionOwner`, `Alias` |
| `address.ts`             | `ToolAddress`, `ConnectionAddress`, and the functions that build and parse them                      |
| `integration.ts`         | `Integration`, `AuthMethod`, `AuthPlacement`, `McpProbe`                                             |
| `connection.ts`          | `Connection`                                                                                         |
| `tool.ts`                | `Tool`, `ToolSummary`                                                                                |
| `oauth.ts`               | `OAuthSessionView`                                                                                   |
| `overview.ts`            | The dashboard aggregates                                                                             |
| `discovery.ts`           | What classifying an endpoint returns                                                                 |
| `registry.ts`            | integrations.sh search shapes                                                                        |
| `version.ts`             | The negotiated protocol version and the gateway release version                                      |
| `json.ts`, `optional.ts` | The helpers every boundary uses                                                                      |

## Why the vocabulary lives here

`Schema.brand("IntegrationSlug")` keys the brand on the string, so two
independent definitions of the same name produce the _same_ TypeScript type
while validating differently. When the gateway and the host each had their own,
the gateway could hand the host a slug the host would have rejected and the
compiler said nothing. One definition per name is what closes that.
