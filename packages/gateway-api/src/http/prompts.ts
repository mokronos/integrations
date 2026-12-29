import { Effect } from "effect"
import { NotFound } from "@integragents/contracts"
import type { FilledPrompt, InputAnswer, IntegrationError, PromptBlock, PromptEntry } from "@integragents/contracts"
import { Integrations } from "@integragents/integrations"
import type { InputAsked } from "@integragents/integrations"
import { asCallerFailureOrQuestion } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { gatewayUriOf, listedByEach } from "./resources.ts"
import type { ProfileConnection } from "@integragents/gateway-core"

/** Every prompt of the connections the profile reaches, named under its connection's alias as tools are. */
export const listProfilePrompts = (
  connections: ReadonlyArray<ProfileConnection>
): Effect.Effect<ReadonlyArray<PromptEntry>, never, GatewayOperationServices> =>
  Effect.flatMap(Integrations, (integrations) =>
    listedByEach(connections, integrations.listPrompts, (alias, prompt) => ({
      ...prompt,
      name: `${alias}__${prompt.name}`
    }))
  )

const addressedBlock = ({ alias }: ProfileConnection, block: PromptBlock): PromptBlock => {
  switch (block.type) {
    case "resource":
      return { ...block, resource: { ...block.resource, uri: gatewayUriOf(alias, block.resource.uri) } }
    case "resource_link":
      return { ...block, uri: gatewayUriOf(alias, block.uri) }
    default:
      return block
  }
}

/** One prompt filled in by the connection its name starts with; the longest alias that fits is the connection's. */
export const getProfilePrompt = (
  connections: ReadonlyArray<ProfileConnection>,
  name: string,
  input: Readonly<Record<string, string>>,
  answer?: InputAnswer
): Effect.Effect<FilledPrompt, IntegrationError | InputAsked, GatewayOperationServices> =>
  Effect.gen(function* () {
    const integrations = yield* Integrations
    const [connection] = connections
      .filter(({ alias }) => name.startsWith(`${alias}__`))
      .toSorted((left, right) => right.alias.length - left.alias.length)
    if (connection === undefined) return yield* new NotFound({ resource: "prompt", id: name })
    const { alias, reference } = connection
    const filled = yield* asCallerFailureOrQuestion(
      integrations.getPrompt(reference, name.slice(alias.length + 2), input, answer),
      reference.integration
    )
    return {
      ...filled,
      messages: filled.messages.map(({ role, content }) => ({ role, content: addressedBlock(connection, content) }))
    }
  })
