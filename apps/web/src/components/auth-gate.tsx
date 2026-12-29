import { createContext, useContext, useState, type ReactNode } from "react"

import { AuthPage } from "@/components/auth-page"
import { IntegrationIcon } from "@/components/integrations/integration-icon"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { logIn, signUp, type Me } from "@/lib/gateway"
import { useAuthProviders, useMe, useMutation } from "@/lib/queries"
import { toastError } from "@/lib/errors"
import { isGatewayError } from "@integragents/contracts"
import { FieldProblem } from "@/components/field-problem"
import { fieldError } from "@/lib/errors"

const SessionContext = createContext<Me | undefined>(undefined)

export const useSession = (): Me | undefined => useContext(SessionContext)

export function AuthGate({ children }: { readonly children: ReactNode }) {
  const me = useMe()

  if (me.isPending) {
    return (
      <div className="flex min-h-svh items-center justify-center">
        <p className="text-muted-foreground text-sm">Connecting to the gateway…</p>
      </div>
    )
  }

  if (me.data === undefined && me.isError) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-3">
        <p className="text-destructive text-sm">{me.error.message}</p>
        <Button variant="outline" size="sm" onClick={() => void me.refetch()} disabled={me.isFetching}>
          Retry
        </Button>
      </div>
    )
  }

  if (me.data?.authenticated !== true) {
    return <SignInPage onAuthenticated={() => me.refetch().then(() => undefined)} />
  }

  return <SessionContext value={me.data}>{children}</SessionContext>
}

type OnAuthenticated = () => Promise<void>

function SignInPage({ onAuthenticated }: { readonly onAuthenticated: OnAuthenticated }) {
  const [creating, setCreating] = useState(false)
  const providers = useAuthProviders().data
  const signupOpen = providers?.signupOpen === true
  const signingUp = creating && signupOpen

  const google = providers?.google
  const continueWithGoogle = () => {
    if (google?.enabled !== true) return
    const destination = new URL(google.startUrl, window.location.origin)
    destination.searchParams.set(
      "returnTo",
      `${window.location.pathname}${window.location.search}${window.location.hash}`
    )
    window.location.assign(destination)
  }

  return (
    <AuthPage title={signingUp ? "Create your account" : "Sign in to Integrations"}>
      <div className="space-y-4">
        {google?.enabled === true ? (
          <>
            <Button type="button" variant="outline" className="h-11 w-full" onClick={continueWithGoogle}>
              <IntegrationIcon host="google.com" /> Continue with Google
            </Button>
            <div className="bg-border h-px" />
          </>
        ) : null}
        {signingUp ? (
          <SignUpForm
            onAuthenticated={onAuthenticated}
            onClosed={(error) => {
              toastError("Could not create the account", error)
              setCreating(false)
            }}
          />
        ) : (
          <SignInForm onAuthenticated={onAuthenticated} />
        )}
        {signupOpen ? (
          <p className="text-muted-foreground pt-2 text-center text-sm">
            {creating ? "Have an account?" : "No account yet?"}{" "}
            <button
              type="button"
              className="text-foreground cursor-pointer hover:underline"
              onClick={() => setCreating(!creating)}
            >
              {creating ? "Sign in" : "Sign up"}
            </button>
          </p>
        ) : null}
      </div>
    </AuthPage>
  )
}

function SignInForm({ onAuthenticated }: { readonly onAuthenticated: OnAuthenticated }) {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const signIn = useMutation({
    mutationFn: () => logIn({ email, password }),
    onSuccess: onAuthenticated,
    onError: (error: Error) => {
      if (!isGatewayError(error) || (error._tag !== "InvalidCredentials" && error._tag !== "InvalidInput")) {
        toastError("Sign in failed", error)
      }
    }
  })
  const emailProblem = fieldError(signIn.error, "email")
  const passwordProblem =
    signIn.error !== null && isGatewayError(signIn.error) && signIn.error._tag === "InvalidCredentials"
      ? signIn.error.message
      : fieldError(signIn.error, "password")

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        signIn.mutate()
      }}
      className="grid gap-4"
    >
      <div className="grid gap-2">
        <Label htmlFor="signin-email">Email</Label>
        <Input
          id="signin-email"
          className="h-11"
          type="email"
          required
          autoComplete="email"
          value={email}
          aria-invalid={emailProblem !== undefined}
          onChange={(event) => setEmail(event.target.value)}
        />
        <FieldProblem problem={emailProblem} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="signin-password">Password</Label>
        <Input
          id="signin-password"
          className="h-11"
          type="password"
          required
          autoComplete="current-password"
          value={password}
          aria-invalid={passwordProblem !== undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
        <FieldProblem problem={passwordProblem} />
      </div>
      <Button type="submit" className="h-11" disabled={signIn.isPending}>
        {signIn.isPending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  )
}

function SignUpForm({
  onAuthenticated,
  onClosed
}: {
  readonly onAuthenticated: OnAuthenticated
  readonly onClosed: (error: Error) => void
}) {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const create = useMutation({
    mutationFn: () => signUp({ email, password }),
    onSuccess: onAuthenticated,
    onError: (error: Error) => {
      if (isGatewayError(error) && error._tag === "SignupClosed") return onClosed(error)
      if (!isGatewayError(error) || (error._tag !== "AlreadyExists" && error._tag !== "InvalidInput")) {
        toastError("Could not create the account", error)
      }
    }
  })
  const emailProblem =
    create.error !== null && isGatewayError(create.error) && create.error._tag === "AlreadyExists"
      ? `${create.error.message}. ${create.error.hint ?? ""}`.trim()
      : fieldError(create.error, "email")
  const passwordProblem = fieldError(create.error, "password")

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        create.mutate()
      }}
      className="grid gap-4"
    >
      <div className="grid gap-2">
        <Label htmlFor="signup-email">Email</Label>
        <Input
          id="signup-email"
          className="h-11"
          type="email"
          required
          autoComplete="email"
          value={email}
          aria-invalid={emailProblem !== undefined}
          onChange={(event) => setEmail(event.target.value)}
        />
        <FieldProblem problem={emailProblem} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="signup-password">Password</Label>
        <Input
          id="signup-password"
          className="h-11"
          type="password"
          required
          minLength={8}
          autoComplete="new-password"
          value={password}
          aria-invalid={passwordProblem !== undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
        {passwordProblem === undefined ? (
          <p className="text-muted-foreground text-xs">At least 8 characters.</p>
        ) : (
          <FieldProblem problem={passwordProblem} />
        )}
      </div>
      <Button type="submit" className="h-11" disabled={create.isPending}>
        {create.isPending ? "Creating…" : "Create account"}
      </Button>
    </form>
  )
}
