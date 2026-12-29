import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { eventsGateway } from "./event-fixtures.ts"
import { testServices } from "./fixtures.ts"
import { defaultTenantId } from "./gateway.ts"
import { profileWithKey } from "./http-support.ts"

describe.concurrent("MCP Events through the gateway", () => {
  it.live("lists a connection's event types under its alias, only to profiles that reach it", () =>
    Effect.gen(function* () {
      const { events, connect, store } = yield* eventsGateway()
      const stranger = yield* profileWithKey(store, "stranger", [])
      const other = yield* connect(stranger.key.secret)

      const listed = yield* Effect.promise(() => events.list())
      const elsewhere = yield* Effect.promise(() => other.events.list())

      expect(listed.events).toMatchObject([
        {
          name: "mail-poll__mail.received",
          description: "A message arrived",
          delivery: ["poll", "push", "webhook"],
          inputSchema: { properties: { from: { type: "string" } } }
        }
      ])
      expect(elsewhere.events).toEqual([])
      yield* Effect.promise(() =>
        expect(other.events.subscribe({ name: "mail-poll__mail.received" })).rejects.toMatchObject({ kind: "notFound" })
      )
    }).pipe(Effect.provide(testServices))
  )

  for (const upstream of ["poll", "webhook"] as const) {
    for (const delivery of ["poll", "push"] as const) {
      it.live(`brings what a server delivers by ${upstream} to a client that asks for it by ${delivery}`, () =>
        Effect.gen(function* () {
          const { events, mails } = yield* eventsGateway([upstream])
          const subscription = yield* Effect.promise(() =>
            events.subscribe({
              name: `mail-${upstream}__mail.received`,
              arguments: { from: "ann@example.com" },
              delivery
            })
          )
          const next = subscription[Symbol.asyncIterator]()

          yield* Effect.promise(() => mails[0]!.receive("bob@example.com", "Not for this subscription"))
          yield* Effect.promise(() => mails[0]!.receive("ann@example.com", "Lunch"))
          const event = yield* Effect.promise(() => next.next())

          expect(event.value).toMatchObject({
            name: `mail-${upstream}__mail.received`,
            data: { from: "ann@example.com", subject: "Lunch" }
          })
          yield* Effect.promise(() => subscription.cancel())
        }).pipe(Effect.provide(testServices))
      )
    }
  }

  it.live("offers the events of all its servers together", () =>
    Effect.gen(function* () {
      const { events, mails } = yield* eventsGateway(["poll", "webhook"])
      const names = ["mail-poll__mail.received", "mail-webhook__mail.received"]

      const listed = yield* Effect.promise(() => events.list())
      const subscriptions = yield* Effect.promise(() => Promise.all(names.map((name) => events.subscribe({ name }))))
      yield* Effect.promise(() => Promise.all(mails.map(({ receive }) => receive("ann@example.com", "Lunch"))))
      const received = yield* Effect.promise(() =>
        Promise.all(subscriptions.map((subscription) => subscription[Symbol.asyncIterator]().next()))
      )

      expect(listed.events.map(({ name }) => name).toSorted()).toEqual(names)
      expect(received.map(({ value }) => value?.name)).toEqual(names)
      yield* Effect.promise(() => Promise.all(subscriptions.map((subscription) => subscription.cancel())))
    }).pipe(Effect.provide(testServices))
  )

  it.live("leaves out what only a webhook brings while no server can reach the gateway", () =>
    Effect.gen(function* () {
      const { events } = yield* eventsGateway(["poll", "webhook"], "http://127.0.0.1:4788")

      const listed = yield* Effect.promise(() => events.list())

      expect(listed.events.map(({ name }) => name)).toEqual(["mail-poll__mail.received"])
    }).pipe(Effect.provide(testServices))
  )

  it.live("ends an open stream once the key it was opened with is revoked", () =>
    Effect.gen(function* () {
      const { events, store, key } = yield* eventsGateway()
      const subscription = yield* Effect.promise(() =>
        events.subscribe({ name: "mail-poll__mail.received", delivery: "push" })
      )
      const next = subscription[Symbol.asyncIterator]().next()

      yield* store.revokeApiKey(defaultTenantId, key.id)

      yield* Effect.promise(() => expect(next).rejects.toMatchObject({ kind: "forbidden" }))
    }).pipe(Effect.provide(testServices))
  )
})
