import { HttpServerResponse } from "effect/http"
import { oauthBrowserPage } from "@integragents/gateway-core"
import type { BrowserPage } from "@integragents/gateway-core"

export const browserPageResponse = (status: number, page: BrowserPage): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(oauthBrowserPage(page), {
    status,
    contentType: "text/html; charset=utf-8",
    headers: { "cache-control": "no-store" }
  })
