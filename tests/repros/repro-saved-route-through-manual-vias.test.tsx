import { expect, test } from "bun:test"
import type { AutoroutingEndEvent } from "lib/events"
import { getTestFixture } from "tests/fixtures/get-test-fixture"

type Circuit = ReturnType<typeof getTestFixture>["circuit"]

/** Splits text at spaces into lines of at most `maxLength` characters. */
function wrapText(text: string, maxLength: number): string[] {
  const lines: string[] = []
  let line = ""
  for (const word of text.split(" ")) {
    if (line && `${line} ${word}`.length > maxLength) {
      lines.push(line)
      line = word
      continue
    }
    line = `${line} ${word}`.trim()
  }
  lines.push(line)
  return lines
}

/** Writes the routed result onto the board: a summary at the top and a label under each through_obstacle crossing. Spaces become two non-breaking spaces because the PCB font's space is narrow and SVG collapses repeated spaces. */
function addRouteExportNotes({
  circuit,
  event,
}: { circuit: Circuit; event: AutoroutingEndEvent }) {
  const note = { layer: "top", font: "tscircuit2024", font_size: 0.3 } as const
  const route = event.simpleRouteJson.traces?.[0]?.route ?? []
  let crossingCount = 0
  for (const point of route) {
    if (point.route_type !== "through_obstacle") continue
    crossingCount++
    circuit.db.pcb_note_text.insert({
      ...note,
      text: `through_obstacle\u00a0\u00a0${crossingCount}`,
      font_size: 0.25,
      anchor_position: { x: point.start.x, y: point.start.y - 0.8 },
      anchor_alignment: "center",
    })
  }
  const lines = [
    `${crossingCount} through_obstacle crossings`,
    `saved paths: ${event.pcbTracePaths?.length ?? 0}`,
    ...wrapText(event.pcbTracePathsUnavailableReason ?? "no export error", 30),
  ]
  for (const [index, text] of lines.entries()) {
    circuit.db.pcb_note_text.insert({
      ...note,
      text: text.replaceAll(" ", "\u00a0\u00a0"),
      anchor_position: { x: 0, y: 2.5 - index * 0.5 },
      anchor_alignment: "center",
    })
  }
}

/** Route the same board from scratch or replay its exported path. */
function PlacedViaBoard({
  paths,
}: { paths?: AutoroutingEndEvent["pcbTracePaths"] }) {
  const footprint = (
    <footprint>
      <smtpad portHints={["pin1"]} width={0.8} height={0.8} shape="rect" />
    </footprint>
  )

  return (
    <board width={8} height={6} layers={2} schematicDisabled isViaInPadAllowed>
      <chip name="U1" pcbX={-2} footprint={footprint} />
      <chip name="U2" pcbX={2} footprint={footprint} />
      <trace from="U1.pin1" to="net.GND" />
      <trace from="U2.pin1" to="net.GND" />
      <via
        pcbX={-2}
        holeDiameter={0.2}
        outerDiameter={0.6}
        connectsTo="net.GND"
      />
      <via
        pcbX={2}
        holeDiameter={0.2}
        outerDiameter={0.6}
        connectsTo="net.GND"
      />
      {paths && (
        <autoroutingphase
          phaseIndex={0}
          connection="U1.pin1"
          pcbTracePaths={paths}
        />
      )}
    </board>
  )
}

test("save and replay a GND route through two manually placed vias", async () => {
  const { circuit } = getTestFixture()
  const completed: AutoroutingEndEvent[] = []
  circuit.on("autorouting:end", (event) =>
    completed.push(structuredClone(event)),
  )
  circuit.add(<PlacedViaBoard />)
  await circuit.renderUntilSettled()

  expect(completed).toHaveLength(1)
  expect(
    completed[0]!.simpleRouteJson.traces?.[0]?.route.map(
      (point) => point.route_type,
    ),
  ).toEqual([
    "wire",
    "through_obstacle",
    "wire",
    "wire",
    "through_obstacle",
    "wire",
  ])
  expect(completed[0]!.pcbTracePathsUnavailableReason).toBeUndefined()
  const paths = completed[0]!.pcbTracePaths
  expect(paths).toHaveLength(1)
  addRouteExportNotes({ circuit, event: completed[0]! })
  await expect(circuit).toMatchPcbSnapshot(import.meta.path)

  const { circuit: replay } = getTestFixture()
  const routers: string[] = []
  replay.on("autorouting:start", (event) => routers.push(event.autorouterName!))
  replay.add(<PlacedViaBoard paths={paths} />)
  await replay.renderUntilSettled()

  expect(routers).toEqual(["precomputed"])
  expect(replay.db.pcb_via.list()).toEqual(circuit.db.pcb_via.list())
  expect(replay.db.pcb_trace.list()).toMatchObject([
    {
      route: expect.arrayContaining([
        expect.objectContaining({
          route_type: "wire",
          layer: "bottom",
          x: -2,
          y: 0,
        }),
        expect.objectContaining({
          route_type: "wire",
          layer: "bottom",
          x: 2,
          y: 0,
        }),
      ]),
    },
  ])
})
