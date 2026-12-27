import { Effect, Layer } from "effect"
import { Digest, SecureRandom } from "effect/crypto"

/** What minting identifiers and hashing secrets needs. */
export type CryptoServices = SecureRandom.SecureRandom | Digest.Digest

/** Bun, Node and the Cloudflare runtime all expose WebCrypto, so one layer serves them all. */
export const webCryptoLayer: Layer.Layer<CryptoServices> = Layer.merge(
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto
)

/** A random identifier, for code that has no crypto service at hand. */
export const randomUuid: Effect.Effect<string> = Effect.sync(() => SecureRandom.uuidV4Unsafe())
