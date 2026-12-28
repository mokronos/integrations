import { Schema } from "effect"
import { BlobHandle } from "./blob.ts"

/**
 * What a tool returned besides its structured result: media, files and
 * resources, in MCP's content vocabulary. Bytes live in the gateway's blob
 * store and travel as handles, so a result never carries base64.
 */
export const MediaAttachment = Schema.Struct({
  type: Schema.Literals(["image", "audio"]),
  blob: BlobHandle
})
export type MediaAttachment = typeof MediaAttachment.Type

export const TextResourceAttachment = Schema.Struct({
  type: Schema.Literal("resource"),
  uri: Schema.String,
  mimeType: Schema.optional(Schema.String),
  text: Schema.String
})
export type TextResourceAttachment = typeof TextResourceAttachment.Type

export const BinaryResourceAttachment = Schema.Struct({
  type: Schema.Literal("resource"),
  uri: Schema.String,
  blob: BlobHandle
})
export type BinaryResourceAttachment = typeof BinaryResourceAttachment.Type

/** A resource the tool pointed at without including it; read it from the server that named it. */
export const ResourceLinkAttachment = Schema.Struct({
  type: Schema.Literal("resource_link"),
  uri: Schema.String,
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number)
})
export type ResourceLinkAttachment = typeof ResourceLinkAttachment.Type

export const Attachment = Schema.Union([
  MediaAttachment,
  TextResourceAttachment,
  BinaryResourceAttachment,
  ResourceLinkAttachment
])
export type Attachment = typeof Attachment.Type

export const blockExtras = {
  /** Who the block is for and how much it matters, as the server marked it. */
  annotations: Schema.optional(Schema.Json),
  meta: Schema.optional(Schema.Record(Schema.String, Schema.Json))
}

/** One content block of an MCP tool's answer, as its server sent it, with bytes moved to the blob store. */
export const ReplyBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String, ...blockExtras }),
  Schema.Struct({ ...MediaAttachment.fields, ...blockExtras }),
  Schema.Struct({ ...TextResourceAttachment.fields, ...blockExtras }),
  Schema.Struct({ ...BinaryResourceAttachment.fields, ...blockExtras }),
  Schema.Struct({ ...ResourceLinkAttachment.fields, ...blockExtras })
])
export type ReplyBlock = typeof ReplyBlock.Type

/** An MCP tool's whole answer in its server's own words, for handing on to an MCP client unchanged. */
export const ToolReply = Schema.Struct({
  content: Schema.Array(ReplyBlock),
  structuredContent: Schema.optional(Schema.Json),
  meta: Schema.optional(Schema.Record(Schema.String, Schema.Json))
})
export type ToolReply = typeof ToolReply.Type

/** What keeps `reply` for MCP clients, as every other caller reads it: `result` and `attachments` say the same. */
export const withoutReply = <A extends { readonly reply?: ToolReply | undefined }>({
  reply: _reply,
  ...rest
}: A): Omit<A, "reply"> => rest
