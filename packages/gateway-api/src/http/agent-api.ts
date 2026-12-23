export type { Authority } from "./middleware.ts"
import { HttpApi } from "effect/http-api"
import { AppsGroup } from "./api/apps.ts"
import { DelegatedGroup } from "./api/delegated.ts"
import { ProvisioningGroup } from "./api/provisioning.ts"

/** The part of the gateway's API that agents call. A module of its own, so their clients load nothing of the rest. */
export const AgentApi = HttpApi.make("@integragents/gateway-api/agent")
  .add(DelegatedGroup)
  .add(ProvisioningGroup)
  .add(AppsGroup)
