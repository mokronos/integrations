import { KeyRound, Plug } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import type { Profile } from "@integragents/contracts"

import { Button } from "@/components/ui/button"
import { CopyField } from "@/components/ui/copy-field"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import * as gateway from "@/lib/gateway"
import { mcpConfiguration } from "@/lib/mcp"
import { keys, useGatewayUrls, useInvalidate, useMutation } from "@/lib/queries"
import { toastError } from "@/lib/errors"

/** Issues one app its own key, named after the app, so its calls are attributed and it can be cut off alone. */
export function AddAppButton({ profile }: { readonly profile: Profile }) {
  const invalidate = useInvalidate()
  const mcpUrl = useGatewayUrls().data?.mcpUrl
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const issue = useMutation({
    mutationFn: () => gateway.issueKey(profile.id, name.trim()),
    onSuccess: () => invalidate(keys.apiKeys(profile.id), keys.profiles, keys.overview),
    onError: (error: Error) => toastError("Could not issue a key", error)
  })
  const secret = issue.data?.secret
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) {
      issue.reset()
      setName("")
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" disabled={profile.revokedAt !== null} />}>
        <KeyRound className="size-4" /> Create a key
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {secret === undefined ? "Create a key for an app without a browser" : "Copy this key now"}
          </DialogTitle>
          <DialogDescription>
            {secret === undefined
              ? "For servers, CI and scripts. Its calls show up under this name, and revoking it cuts off only this app."
              : "The gateway stores only its hash. The key cannot be shown again."}
          </DialogDescription>
        </DialogHeader>
        {secret === undefined ? (
          <form
            className="space-y-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              if (name.trim() && !issue.isPending) issue.mutate()
            }}
          >
            <Label htmlFor="app-name">App name</Label>
            <Input
              id="app-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Nightly report"
              autoFocus
            />
          </form>
        ) : (
          <CopyField value={secret} label="Key" />
        )}
        <DialogFooter>
          {secret === undefined ? (
            <Button onClick={() => issue.mutate()} disabled={name.trim().length === 0 || issue.isPending}>
              {issue.isPending ? "Issuing…" : "Issue key"}
            </Button>
          ) : (
            <>
              {mcpUrl === undefined ? null : (
                <Button
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(mcpConfiguration(name, mcpUrl, secret)).then(
                      () => toast.success("MCP configuration copied"),
                      () =>
                        toast.error("Could not copy the MCP configuration", { description: "Copy the key instead." })
                    )
                  }}
                >
                  <Plug className="size-4" /> Copy MCP configuration
                </Button>
              )}
              <Button onClick={() => changeOpen(false)}>Done</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
