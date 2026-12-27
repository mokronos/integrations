import { useEffect, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { Link, useSearchParams } from "react-router"
import { Schema } from "effect"

import { ApprovalList } from "@/components/approvals/approval-list"
import { LoadingRows, Page, QueryError } from "@/components/page"
import { firstPage, Pagination } from "@/components/pagination"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useApprovals, useDecidedApprovals } from "@/lib/queries"
import type { ListedApproval } from "@integragents/contracts"

const View = Schema.Literals(["waiting", "decided"])
const decodeView = Schema.decodeUnknownSync(View)

function Listing({
  error,
  isPending,
  approvals,
  empty,
  selected
}: {
  readonly error: Error | null
  readonly isPending: boolean
  readonly approvals: ReadonlyArray<ListedApproval>
  readonly empty: string
  readonly selected: string | null
}) {
  useEffect(() => {
    if (selected === null || isPending) return
    document.getElementById(`approval-${selected}`)?.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [isPending, selected])

  return (
    <>
      <QueryError error={error} />
      {isPending ? (
        <LoadingRows />
      ) : approvals.length === 0 ? (
        <Card>
          <CardContent className="text-muted-foreground flex flex-col items-center gap-2 py-12 text-sm">
            <ShieldCheck className="size-6" />
            {empty}
          </CardContent>
        </Card>
      ) : (
        <ApprovalList approvals={approvals} selected={selected} />
      )}
    </>
  )
}

function Waiting({ selected }: { readonly selected: string | null }) {
  const { data = [], error, isPending } = useApprovals()
  return (
    <Listing
      error={error}
      isPending={isPending}
      approvals={data}
      empty="Nothing is waiting for you."
      selected={selected}
    />
  )
}

function Decided({ selected }: { readonly selected: string | null }) {
  const [range, setRange] = useState(firstPage)
  const { data, error, isPending } = useDecidedApprovals(range)
  const approvals = data?.approvals ?? []
  const total = data?.total ?? 0
  return (
    <>
      <Listing
        error={error}
        isPending={isPending}
        approvals={approvals}
        empty="Nothing decided yet."
        selected={selected}
      />
      {isPending || (total === 0 && range.offset === 0) ? null : (
        <Pagination range={range} shown={approvals.length} total={total} onChange={setRange} />
      )}
    </>
  )
}

export function ApprovalsRoute() {
  const [searchParams] = useSearchParams()
  const selected = searchParams.get("approval")
  const [view, setView] = useState<typeof View.Type>("waiting")

  return (
    <Page
      title="Approvals"
      description="Calls waiting for your decision. An approved call runs once, exactly as shown."
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={view} onValueChange={(value) => setView(decodeView(value))}>
          <TabsList>
            <TabsTrigger value="waiting">Waiting</TabsTrigger>
            <TabsTrigger value="decided">Recently decided</TabsTrigger>
          </TabsList>
        </Tabs>
        {view === "decided" ? (
          <Button variant="ghost" size="sm" render={<Link to="/activity" />}>
            Full history in Activity
          </Button>
        ) : null}
      </div>

      {view === "waiting" ? <Waiting selected={selected} /> : <Decided selected={selected} />}
    </Page>
  )
}
