import { Schema } from "effect"
import { blockExtras, ResourceLinkAttachment } from "./attachment.ts"
import { ResourceContents } from "./resource.ts"
import { ToolIcon, ToolMeta } from "./tool.ts"

/** A prompt an integration's server offers, in MCP's shape; `meta` is its `_meta`. */
export const PromptEntry = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  arguments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        title: Schema.optional(Schema.String),
        description: Schema.optional(Schema.String),
        required: Schema.optional(Schema.Boolean)
      })
    )
  ),
  icons: Schema.optional(Schema.Array(ToolIcon)),
  meta: Schema.optional(ToolMeta)
})
export type PromptEntry = typeof PromptEntry.Type

export const PromptTextBlock = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  ...blockExtras
})
/** Bytes, base64 as MCP carries them. */
export const PromptMediaBlock = Schema.Struct({
  type: Schema.Literals(["image", "audio"]),
  data: Schema.String,
  mimeType: Schema.String,
  ...blockExtras
})
export const PromptResourceBlock = Schema.Struct({
  type: Schema.Literal("resource"),
  resource: ResourceContents,
  ...blockExtras
})
export const PromptLinkBlock = Schema.Struct({ ...ResourceLinkAttachment.fields, ...blockExtras })

export const PromptBlock = Schema.Union([PromptTextBlock, PromptMediaBlock, PromptResourceBlock, PromptLinkBlock])
export type PromptBlock = typeof PromptBlock.Type

/** A prompt filled in with its arguments: the messages a client puts into the conversation. */
export const FilledPrompt = Schema.Struct({
  description: Schema.optional(Schema.String),
  messages: Schema.Array(Schema.Struct({ role: Schema.Literals(["user", "assistant"]), content: PromptBlock })),
  meta: Schema.optional(ToolMeta)
})
export type FilledPrompt = typeof FilledPrompt.Type
