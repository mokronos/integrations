import type { ReactNode } from "react"

import { Logo } from "@/components/logo"

/** A page of its own that asks a person one thing: who they are, or whether an app may connect. */
export function AuthPage({
  mark = <Logo className="size-11" />,
  title,
  subtitle,
  children
}: {
  readonly mark?: ReactNode
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly children?: ReactNode
}) {
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <div className="flex w-full max-w-md flex-col items-center">
        {mark}
        <h1 className="mt-7 text-center text-xl font-medium tracking-tight text-balance">{title}</h1>
        {subtitle === undefined ? null : (
          <p className="text-muted-foreground mt-1.5 text-center text-sm text-balance">{subtitle}</p>
        )}
        <div className="mt-8 w-full max-w-xs">{children}</div>
      </div>
    </main>
  )
}
