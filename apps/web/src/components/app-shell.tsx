import { Suspense, useState } from "react"
import { NavLink, Outlet, useNavigate } from "react-router"
import {
  Activity,
  Bot,
  House,
  Inbox,
  LogOut,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Settings,
  Sun
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Logo } from "@/components/logo"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { logOut } from "@/lib/gateway"
import { useApprovals, useGatewayEvents } from "@/lib/queries"
import { cn } from "@/lib/utils"
import { useSession } from "@/components/auth-gate"
import { toastError } from "@/lib/errors"

const navigation = [
  { to: "/", label: "Home", icon: House },
  { to: "/approvals", label: "Approvals", icon: Inbox },
  { to: "/integrations", label: "Integrations", icon: Plug },
  { to: "/profiles", label: "Profiles", icon: Bot },
  { to: "/activity", label: "Activity", icon: Activity },
  { to: "/settings", label: "Settings", icon: Settings }
] as const

function PendingBadge({ compact }: { readonly compact: boolean }) {
  const approvals = useApprovals()
  const count = approvals.data?.length ?? 0
  if (count === 0) return null
  return (
    <Badge
      variant="destructive"
      className={compact ? "absolute -right-1 -top-1 h-4 min-w-4 px-1 text-[0.625rem]" : "ml-auto"}
    >
      {count}
    </Badge>
  )
}

function SignOutButton() {
  const navigate = useNavigate()
  return (
    <Button
      type="button"
      variant="ghost"
      className="w-full justify-start gap-2 px-2 text-sm"
      onClick={() => {
        void logOut()
          .then(() => {
            navigate(0)
          })
          .catch((error: Error) => toastError("Could not sign out", error))
      }}
    >
      <LogOut className="size-4" />
      Sign out
    </Button>
  )
}

export function AppShell({
  dark,
  onDarkChange
}: {
  readonly dark: boolean
  readonly onDarkChange: (dark: boolean) => void
}) {
  const session = useSession()
  useGatewayEvents()
  const [expanded, setExpanded] = useState(() => window.innerWidth >= 1024)

  return (
    <div className="bg-background flex h-svh overflow-hidden">
      <aside
        className={cn(
          "bg-sidebar text-sidebar-foreground flex min-h-0 shrink-0 flex-col gap-1 overflow-y-auto border-r p-2 transition-[width]",
          expanded ? "w-60" : "w-16"
        )}
      >
        <div className={cn("flex h-14 items-center", expanded ? "justify-between px-2" : "justify-center")}>
          {expanded ? (
            <div className="flex min-w-0 items-center gap-2.5">
              <Logo className="size-5 shrink-0" />
              <p className="truncate font-semibold">Integrations</p>
            </div>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={expanded ? "Collapse navigation" : "Expand navigation"}
            title={expanded ? "Collapse navigation" : "Expand navigation"}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <PanelLeftClose /> : <PanelLeftOpen />}
          </Button>
        </div>
        <nav className="flex flex-col gap-0.5">
          {navigation.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === "/"}
              aria-label={expanded ? undefined : item.label}
              title={expanded ? undefined : item.label}
              className={({ isActive }) =>
                cn(
                  "relative flex h-9 items-center rounded-md text-sm transition-colors",
                  expanded ? "gap-2 px-2" : "justify-center px-0",
                  isActive
                    ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
                    : "hover:bg-sidebar-accent/50"
                )
              }
            >
              {({ isActive }) => (
                <>
                  <item.icon className={cn("size-4", isActive && "text-primary")} />
                  {expanded ? item.label : null}
                  {item.to === "/approvals" ? <PendingBadge compact={!expanded} /> : null}
                </>
              )}
            </NavLink>
          ))}
        </nav>
        <div className={cn("mt-auto space-y-3", expanded ? "px-2" : "flex justify-center")}>
          {expanded ? (
            <>
              <label htmlFor="appearance" className="flex cursor-pointer items-center gap-2 text-sm">
                {dark ? <Moon className="size-4" /> : <Sun className="size-4" />}
                <span>Dark mode</span>
                <Switch id="appearance" className="ml-auto" checked={dark} onCheckedChange={onDarkChange} />
              </label>
              {session?.authenticated === true && session.kind === "session" ? <SignOutButton /> : null}
            </>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={dark ? "Use light mode" : "Use dark mode"}
              title={dark ? "Use light mode" : "Use dark mode"}
              onClick={() => onDarkChange(!dark)}
            >
              {dark ? <Moon /> : <Sun />}
            </Button>
          )}
        </div>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">
        <Suspense
          fallback={
            <div className="flex flex-1 flex-col gap-6 p-4 sm:p-6" aria-hidden>
              <div className="space-y-2">
                <Skeleton className="h-8 w-48" />
                <Skeleton className="h-4 w-72 max-w-full" />
              </div>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {Array.from({ length: 6 }, (_, index) => (
                  <Skeleton key={index} className="h-32 w-full" />
                ))}
              </div>
            </div>
          }
        >
          <Outlet />
        </Suspense>
      </main>
    </div>
  )
}
