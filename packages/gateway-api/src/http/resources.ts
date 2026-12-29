import { Effect, Option } from "effect"
import { Base64 } from "effect/encoding"
import {
  aliasForConnection,
  blobResourceUri,
  connectionFor,
  connectionOwner,
  connectionRefKey,
  connectionRefOf,
  connectionResourceTemplate,
  connectionResourceUri,
  connectionSkillUri,
  isDelegationTemplate,
  NotFound,
  parseResourceUri,
  skillResourceScheme,
  userOwner
} from "@integragents/contracts"
import type {
  Alias,
  BlobId,
  Connection,
  ConnectionRef,
  InputAnswer,
  IntegrationError,
  Profile,
  ResourceContents,
  ResourceEntry,
  ResourceTemplateEntry,
  SubjectId
} from "@integragents/contracts"
import { BlobStore, Integrations } from "@integragents/integrations"
import type { ConnectionReference, InputAsked, IntegrationFailure } from "@integragents/integrations"
import { GatewayStoreService } from "@integragents/gateway-core"
import { capture } from "./observability.ts"
import { asCallerFailure, asCallerFailureOrQuestion } from "./operations.ts"
import { readSkillFile } from "./skills.ts"
import type { GatewayOperationServices } from "./operations.ts"

/** A connection the profile reaches, and the alias its tools and resources go by. */
export interface ProfileConnection {
  readonly alias: Alias
  readonly reference: ConnectionReference
}

/** A profile, and the person whose own connections it reaches; only shared ones when it acts for nobody. */
export interface Reach {
  readonly profile: Profile
  readonly subject: SubjectId | undefined
}

/** A connection the profile has a tool on, and the account behind it: none when its person never connected one. */
export interface HeldAccount {
  readonly held: ConnectionRef
  readonly account: Connection | undefined
}

export const isConnected = ({ account }: HeldAccount): boolean => account?.status === "connected"

export const heldAccounts = Effect.fnUntraced(function* ({ profile, subject }: Reach) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const reached = (yield* capture(store.listHeldConnections(profile.id))).flatMap((held) => {
    const connection = connectionFor(held, subject)
    return connection === undefined ? [] : [{ held, connection }]
  })
  const owners = new Set(reached.map(({ connection }) => connectionOwner(connection)))
  const accounts = yield* Effect.forEach(owners, (owner) => capture(integrations.listConnections({ owner })), {
    concurrency: "unbounded"
  })
  const byKey = new Map(
    accounts
      .flat()
      .map((account) => [connectionRefKey(connectionRefOf(account.owner, account.integration, account.name)), account])
  )
  return reached.map(({ held, connection }): HeldAccount => ({
    held,
    account: byKey.get(connectionRefKey(connection))
  }))
})

/** The connections a profile has a tool on, but for those of a person who has not connected them. */
export const profileConnections = Effect.fnUntraced(function* ({ profile, subject }: Reach) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const held = yield* capture(store.listHeldConnections(profile.id))
  const own =
    held.some(isDelegationTemplate) && subject !== undefined
      ? yield* capture(integrations.listConnections({ owner: userOwner(subject) }))
      : []
  return held.flatMap((entry): ReadonlyArray<ProfileConnection> => {
    const connection = connectionFor(entry, subject)
    if (connection === undefined) return []
    const { integration, name } = connection
    const connected =
      !isDelegationTemplate(entry) || own.some((mine) => mine.integration === integration && mine.name === name)
    return connected
      ? [{ alias: aliasForConnection(entry), reference: { owner: connectionOwner(connection), integration, name } }]
      : []
  })
})

/**
 * What each connection lists, all in one. A connection that cannot be listed
 * leaves its entries out rather than failing the rest.
 */
export const listedByEach = <A>(
  connections: ReadonlyArray<ProfileConnection>,
  list: (reference: ConnectionReference) => Effect.Effect<ReadonlyArray<A>, IntegrationFailure>,
  addressed: (alias: Alias, entry: A) => A
): Effect.Effect<ReadonlyArray<A>, never, GatewayOperationServices> =>
  Effect.map(
    Effect.forEach(
      connections,
      ({ alias, reference }) =>
        asCallerFailure(list(reference), reference.integration).pipe(
          Effect.map((entries) => entries.map((entry) => addressed(alias, entry))),
          Effect.catch((failure) =>
            Effect.logWarning("A connection could not be listed", failure).pipe(
              Effect.annotateLogs({ alias }),
              Effect.as([])
            )
          )
        ),
      { concurrency: 4 }
    ),
    (listed) => listed.flat()
  )

/** A skill's files keep the address its skill listing gives them; everything else goes under the connection. */
export const gatewayUriOf = (alias: Alias, uri: string): string =>
  uri.startsWith(skillResourceScheme) ? connectionSkillUri(alias, uri) : connectionResourceUri(alias, uri)

const addressed = (alias: Alias, resource: ResourceEntry): ResourceEntry => ({
  ...resource,
  uri: gatewayUriOf(alias, resource.uri)
})

const addressedContents = (alias: Alias, contents: ResourceContents): ResourceContents => ({
  ...contents,
  uri: gatewayUriOf(alias, contents.uri)
})

/** A resource its server does not have is unknown by the URI the caller used, not by the server's own. */
const asAskedFor =
  (uri: string) =>
  <A, R>(
    read: Effect.Effect<A, IntegrationError | InputAsked, R>
  ): Effect.Effect<A, IntegrationError | InputAsked, R> =>
    Effect.mapError(read, (error) =>
      error._tag === "NotFound" && error.resource === "resource"
        ? new NotFound({ resource: "resource", id: uri })
        : error
    )

type ResourceOperation<A> = Effect.Effect<A, IntegrationError, GatewayOperationServices>

/** What every connection the profile reaches lists, under the gateway's own URIs. */
export const listProfileResources = (
  connections: ReadonlyArray<ProfileConnection>
): ResourceOperation<ReadonlyArray<ResourceEntry>> =>
  Effect.flatMap(Integrations, (integrations) => listedByEach(connections, integrations.listResources, addressed))

export const listProfileResourceTemplates = (
  connections: ReadonlyArray<ProfileConnection>
): ResourceOperation<ReadonlyArray<ResourceTemplateEntry>> =>
  Effect.flatMap(Integrations, (integrations) =>
    listedByEach(connections, integrations.listResourceTemplates, (alias, template) => ({
      ...template,
      uriTemplate: template.uriTemplate.startsWith(skillResourceScheme)
        ? connectionSkillUri(alias, template.uriTemplate)
        : connectionResourceTemplate(alias, template.uriTemplate)
    }))
  )

const readBlob = (uri: string, id: BlobId): ResourceOperation<ReadonlyArray<ResourceContents>> =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore
    const opened = yield* capture(blobs.open(id))
    const bytes = yield* capture(blobs.readAll(id))
    return [{ uri, mimeType: opened.metadata.contentType, blob: Base64.encode(bytes) }]
  })

/**
 * One resource by its gateway URI: a blob the gateway keeps, or what a
 * connection's server serves, read only from a connection the profile reaches.
 */
export const readProfileResource = (
  connections: ReadonlyArray<ProfileConnection>,
  uri: string,
  answer?: InputAnswer
): Effect.Effect<ReadonlyArray<ResourceContents>, IntegrationError | InputAsked, GatewayOperationServices> =>
  Effect.gen(function* () {
    if (uri.startsWith(skillResourceScheme)) return yield* readSkillFile(connections, uri)
    const address = parseResourceUri(uri)
    if (Option.isNone(address)) return yield* new NotFound({ resource: "resource", id: uri })
    const resource = address.value
    if (resource.kind === "blob") return yield* readBlob(blobResourceUri(resource.id), resource.id)
    const connection = connections.find((candidate) => candidate.alias === resource.alias)
    if (connection === undefined) return yield* new NotFound({ resource: "resource", id: uri })
    const integrations = yield* Integrations
    const contents = yield* asCallerFailureOrQuestion(
      integrations.readResource(connection.reference, resource.uri, answer),
      connection.reference.integration
    ).pipe(asAskedFor(uri))
    return contents.map((entry) => addressedContents(connection.alias, entry))
  })
