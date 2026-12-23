import { Effect, Layer } from "effect"
import { Digest, SecureRandom } from "effect/crypto"

/** What minting identifiers and hashing secrets needs. */
export type CryptoServices = SecureRandom.SecureRandom | Digest.Digest

/**
 * Randomness and digests over the platform's WebCrypto, which Bun, Node, and the
 * Cloudflare runtime all expose as `globalThis.crypto`. One layer covers every
 * place the gateway runs, so minting an identifier does not depend on which
 * one it is running in.
 */
export const webCryptoLayer: Layer.Layer<CryptoServices> = Layer.merge(
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto
)

/** A random identifier, for code that has no crypto service at hand. */
export const randomUuid: Effect.Effect<string> = Effect.sync(() => SecureRandom.uuidV4Unsafe())
