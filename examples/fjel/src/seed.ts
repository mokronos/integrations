import {
  CabinId,
  CrewId,
  LineId,
  Sku,
  SnagNumber,
  type Cabin,
  type CrewMember,
  type Inspection,
  type InspectionKind,
  type Line,
  type Mark,
  type Part,
  type SnagDetail,
  type SnagState
} from "./domain.ts"

const random = (() => {
  let state = 0x5eed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
})()

const below = (limit: number): number => Math.floor(random() * limit)

const pick = <A>(items: ReadonlyArray<A>): A => {
  const item = items[below(items.length)]
  if (item === undefined) throw new Error("cannot pick from an empty list")
  return item
}

const shuffled = <A>(items: ReadonlyArray<A>): ReadonlyArray<A> =>
  items
    .map((item) => ({ item, order: random() }))
    .toSorted((left, right) => left.order - right.order)
    .map(({ item }) => item)

const lines: ReadonlyArray<Line> = [
  { id: LineId.make("L-ULV"), name: "Ulvtind", valley: "BRU", summit: "ULV", lengthMetres: 2840 },
  { id: LineId.make("L-SKA"), name: "Skardet", valley: "BRU", summit: "SKA", lengthMetres: 1910 },
  { id: LineId.make("L-HRO"), name: "Hrossfell", valley: "MOE", summit: "HRO", lengthMetres: 3320 },
  { id: LineId.make("L-TVE"), name: "Tverrlia", valley: "MOE", summit: "TVE", lengthMetres: 1260 },
  { id: LineId.make("L-GRA"), name: "Gråkollen", valley: "SUN", summit: "GRA", lengthMetres: 2475 },
  { id: LineId.make("L-NIP"), name: "Nipa", valley: "SUN", summit: "NIP", lengthMetres: 1735 }
]

const crew: ReadonlyArray<CrewMember> = [
  ["Aslaug Brekke", "BRU", "rigger"],
  ["Torvald Eide", "BRU", "electrician"],
  ["Mirja Koskela", "BRU", "operator"],
  ["Iver Dalset", "MOE", "rigger"],
  ["Runa Fjeld", "MOE", "rigger"],
  ["Piotr Zawada", "MOE", "electrician"],
  ["Sunniva Lohne", "MOE", "operator"],
  ["Eskil Hagen", "SUN", "rigger"],
  ["Nadia Behrouzi", "SUN", "electrician"],
  ["Jorunn Vik", "SUN", "operator"]
].map(([name, station, role], index) => ({
  id: CrewId.make(`crew-${String(index + 1).padStart(2, "0")}`),
  name: name ?? "",
  station: station ?? "",
  role: role === "rigger" || role === "electrician" ? role : "operator"
}))

const cabins: ReadonlyArray<Cabin> = Array.from({ length: 72 }, (_, index) => {
  const model = pick(["Omega 6", "Omega 8", "Kestrel 10"])
  return {
    id: CabinId.make(`C-${String(index + 1).padStart(3, "0")}`),
    line: (lines[index % lines.length] ?? pick(lines)).id,
    model,
    seats: Number(model.split(" ")[1]),
    running: random() > 0.12
  }
})

const parts: ReadonlyArray<Part> = [
  ["GRP-110", "Grip jaw, left", 4, 6],
  ["GRP-111", "Grip jaw, right", 0, 6],
  ["GRP-140", "Grip spring", 31, 20],
  ["GRP-205", "Grip pivot pin", 12, 10],
  ["BRK-020", "Brake shoe", 0, 12],
  ["BRK-031", "Brake actuator", 2, 2],
  ["BRK-044", "Brake cable, 3 m", 9, 5],
  ["DOR-007", "Door rail roller", 58, 40],
  ["DOR-012", "Door latch switch", 0, 8],
  ["DOR-019", "Door motor", 3, 2],
  ["SWY-300", "Sway damper", 1, 4],
  ["SWY-315", "Damper bushing", 44, 25],
  ["ROP-500", "Rope sheave liner", 120, 80],
  ["ROP-512", "Sheave bearing", 0, 10],
  ["ELC-061", "Telemetry beacon", 7, 6],
  ["ELC-066", "Beacon battery", 0, 30],
  ["ELC-090", "Cabin light strip", 22, 10],
  ["GLS-001", "Window pane, Omega", 5, 4],
  ["GLS-002", "Window pane, Kestrel", 2, 3],
  ["SEA-010", "Seat cushion", 36, 12]
].map(([sku, name, stock, reorderAt]) => ({
  sku: Sku.make(String(sku)),
  name: String(name),
  stock: Number(stock),
  reorderAt: Number(reorderAt)
}))

const marks: ReadonlyArray<Mark> = [
  { name: "autolog", meaning: "Raised by cabin telemetry, not by a person" },
  { name: "cold", meaning: "Nobody touched it for 30 days" },
  { name: "wind", meaning: "Happens in wind above 14 m/s" },
  { name: "grip", meaning: "About the clamp that holds the rope" },
  { name: "door", meaning: "About cabin doors" },
  { name: "ice", meaning: "Caused by ice or snow" },
  { name: "sway", meaning: "About damping or cabin movement" },
  { name: "rope", meaning: "About the haul rope or sheaves" },
  { name: "guest", meaning: "A guest reported it" }
]

const lastDay = Date.UTC(2026, 11, 22)
const dayMillis = 86_400_000
const dayOf = (millis: number): string => new Date(millis).toISOString().slice(0, 10)

const inspectionKinds: ReadonlyArray<InspectionKind> = ["grip", "brake", "door", "sway"]

const inspections: ReadonlyArray<Inspection> = cabins
  .flatMap((cabin) =>
    inspectionKinds.flatMap((kind) =>
      Array.from({ length: 8 }, (_, round) => {
        const roll = random()
        const result = roll < 0.08 ? ("fail" as const) : roll < 0.2 ? ("watch" as const) : ("pass" as const)
        return {
          cabin: cabin.id,
          kind,
          result,
          doneOn: dayOf(lastDay - (round * 45 + below(30)) * dayMillis),
          doneBy: pick(crew).id,
          note:
            result === "pass"
              ? "Within tolerance."
              : result === "watch"
                ? `Wear near the limit, check the ${kind} again early.`
                : `Out of tolerance, ${kind} must be repaired before the next season check.`
        }
      })
    )
  )
  .toSorted((left, right) => left.doneOn.localeCompare(right.doneOn))
  .map((inspection, index) => ({ id: `IN-${4001 + index}`, ...inspection }))

const openings = [
  "Beacon lost contact twice between tower 4 and tower 6.",
  "Noticed during the morning ride, the noise is louder on the way up.",
  "Reading was outside the band for eleven minutes and then recovered.",
  "The operator stopped the line for four minutes to look at it.",
  "Found during cleaning, nobody had written it down before."
]
const followUps = [
  "Checked the neighbouring cabins and they look fine.",
  "Same place as last season, so the earlier repair probably did not hold.",
  "Safe to keep running at reduced speed until the next service window.",
  "Photos are on the station tablet.",
  "Tightened it for now, but it needs a proper fix."
]
const subjects = [
  "Grip reading",
  "Door latch",
  "Sway damper",
  "Beacon signal",
  "Window seal",
  "Sheave noise",
  "Lighting"
]
const findings = ["out of band", "keeps dropping", "is worn", "rattles above tower 5", "fails on restart", "froze shut"]

/** Snags raised per month of 2026, January first. */
const perMonth = [96, 88, 92, 84, 79, 75, 81, 90, 118, 174, 131, 109]
const october = 9

/** How often each mark appears in October, so a month's report has one right answer. */
const octoberMarks = new Map([
  ["autolog", 109],
  ["cold", 19],
  ["wind", 18],
  ["grip", 15],
  ["door", 13],
  ["ice", 11],
  ["sway", 9],
  ["rope", 6],
  ["guest", 4]
])
const octoberBusiest = [27, 24, 22, 19, 17]

const marksForMonth = (month: number, count: number): ReadonlyArray<ReadonlyArray<string>> => {
  const assigned = Array.from({ length: count }, (): Array<string> => [])
  for (const mark of marks) {
    const share = octoberMarks.get(mark.name) ?? 0
    const wanted = month === october ? share : Math.round((share / 174) * count * (0.7 + random() * 0.6))
    for (const index of shuffled(assigned.map((_, position) => position)).slice(0, wanted)) {
      assigned[index]?.push(mark.name)
    }
  }
  return assigned
}

const stateFor = (month: number): SnagState => {
  const unfinished = month >= 9 ? 0.34 : 0.12
  const roll = random()
  return roll < unfinished * 0.7 ? "open" : roll < unfinished ? "parked" : "cleared"
}

const snags: ReadonlyArray<SnagDetail> = perMonth
  .flatMap((count, month) => {
    const assigned = marksForMonth(month, count)
    const busiest = month === october ? shuffled(assigned.map((_, index) => index)).slice(0, octoberBusiest.length) : []
    const days = month === 11 ? 22 : new Date(Date.UTC(2026, month + 1, 0)).getUTCDate()
    return assigned.map((snagMarks, index) => {
      const raised = Date.UTC(2026, month, 1) + below(days * dayMillis)
      const cabin = random() < 0.82 ? pick(cabins) : null
      const state = stateFor(month)
      const rank = busiest.indexOf(index)
      const remarkCount = rank === -1 ? below(9) : (octoberBusiest[rank] ?? 0)
      return {
        title: `${pick(subjects)} ${pick(findings)}`,
        state,
        line: cabin?.line ?? pick(lines).id,
        cabin: cabin?.id ?? null,
        marks: snagMarks,
        remarks: remarkCount,
        awaiting:
          state === "cleared" || random() < 0.45
            ? []
            : shuffled(parts)
                .slice(0, 1 + below(2))
                .map((part) => part.sku),
        raisedAt: new Date(raised).toISOString(),
        raisedBy: pick(crew).id,
        clearedAt:
          state === "cleared"
            ? new Date(Math.min(raised + (1 + below(20)) * dayMillis, lastDay + dayMillis - 1)).toISOString()
            : null,
        body: `${pick(openings)} ${pick(followUps)} ${pick(followUps)}`,
        remarkLog: Array.from({ length: remarkCount }, (_, position) => ({
          at: new Date(raised + (position + 1) * 3_600_000).toISOString(),
          by: pick(crew).id,
          text: pick(followUps)
        }))
      }
    })
  })
  .toSorted((left, right) => left.raisedAt.localeCompare(right.raisedAt))
  .map((snag, index) => ({ number: SnagNumber.make(1201 + index), ...snag }))

export const seed = { lines, crew, cabins, parts, marks, inspections, snags }
