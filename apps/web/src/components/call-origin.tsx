import type { Caller, ProfileId } from "@integragents/contracts"
import { Link } from "react-router"

import { Field } from "@/components/fields"
import { useProfiles } from "@/lib/queries"

/** Which profile a call was made under, and the app that made it. */
export function CallOrigin({ profileId, caller }: { readonly profileId: ProfileId | null; readonly caller: Caller }) {
  const profile = useProfiles().data?.find((entry) => entry.profile.id === profileId)?.profile
  const app = [caller.credentialName, caller.agent].filter((part) => part !== null).join(" · ")
  return (
    <>
      {profileId === null ? null : (
        <Field label="Profile">
          <Link to={`/profiles/${profileId}`} className="hover:underline">
            {profile?.name ?? "Unknown profile"}
          </Link>
        </Field>
      )}
      {app === "" ? null : <Field label="App">{app}</Field>}
    </>
  )
}
