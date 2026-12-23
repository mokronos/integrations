import { Schema } from "effect"

export const gatewayVersion = "0.3.2"

export const gatewayProtocolVersion = 3

/** Carries the protocol version a client speaks; a gateway that speaks another one refuses the request. */
export const protocolVersionHeader = "x-integrations-protocol"

export const GatewayMetadata = Schema.Struct({
  ok: Schema.Literal(true),
  protocolVersion: Schema.Int,
  gatewayVersion: Schema.String
})
export type GatewayMetadata = typeof GatewayMetadata.Type
