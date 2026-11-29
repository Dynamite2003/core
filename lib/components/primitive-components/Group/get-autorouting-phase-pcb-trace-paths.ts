import { fanoutTracePath } from "@tscircuit/props"
import { applyToPoint, inverse } from "transformation-matrix"
import type { PcbPort } from "circuit-json"
import type { z } from "zod"
import type {
  SimpleRouteJson,
  SimplifiedPcbTrace,
  SingleLayerConnectionPoint,
} from "lib/utils/autorouting/SimpleRouteJson"
import { pcbViasSharePhysicalHole } from "lib/utils/autorouting/compare-pcb-vias"
import type { Port } from "../Port"
import type { IGroup } from "./IGroup"
import type { ISubcircuit } from "./Subcircuit/ISubcircuit"
import { getSavedPcbTracePathTransform } from "./get-saved-pcb-trace-path-transform"
import {
  getSavedAutoroutingPhaseTracesFromPaths,
  getValidatedCompleteSavedPaths,
} from "./get-saved-autorouting-phase-traces"
import {
  getSavedPhaseRouteContacts,
  getSavedRoutePointLayers,
} from "./get-saved-route-contacts"

export type AutoroutingPhasePcbTracePaths = {
  pcbTracePaths?: z.output<typeof fanoutTracePath>[]
  pcbTracePathsUnavailableReason?: string
}

type PcbPortId = PcbPort["pcb_port_id"]
type RoutePoint = SimplifiedPcbTrace["route"][number]
type WireOrVia = Extract<RoutePoint, { x: number }>
type RoutingSubcircuit = Pick<
  ISubcircuit,
  "selectOne" | "selectAll" | "root" | "subcircuit_id"
>

/** Encode a crossing when replay can reuse the existing plated hole. */
function getSavedViaFromObstacle({
  point,
  subcircuit,
  input,
}: {
  point: Extract<RoutePoint, { route_type: "through_obstacle" }>
  subcircuit: RoutingSubcircuit
  input: SimpleRouteJson
}): WireOrVia | undefined {
  const viaId = point.circuitJsonMetadata?.pcb_via_id
  if (!viaId) return
  const via = subcircuit.root?.db.pcb_via.get(viaId)
  if (
    !via ||
    via.net_is_assignable ||
    via.subcircuit_id !== subcircuit.subcircuit_id ||
    point.start.x !== point.end.x ||
    point.start.y !== point.end.y
  )
    return

  const fromLayer = via.layers.find((layer) => layer === point.from_layer)
  const toLayer = via.layers.find((layer) => layer === point.to_layer)
  if (!fromLayer || !toLayer || fromLayer === toLayer) return
  const replayVia = {
    route_type: "via" as const,
    ...point.start,
    from_layer: fromLayer,
    to_layer: toLayer,
    via_diameter: via.outer_diameter,
    via_hole_diameter: via.hole_diameter,
  }
  if (
    pcbViasSharePhysicalHole(via, {
      ...via,
      ...point.start,
      layers: getSavedRoutePointLayers(replayVia, input),
    })
  ) {
    return replayVia
  }
}

const touches = (
  point: WireOrVia,
  terminal: SingleLayerConnectionPoint,
  end = false,
) =>
  Math.hypot(point.x - terminal.x, point.y - terminal.y) < 1e-4 &&
  (point.route_type === "wire"
    ? point.layer
    : end
      ? point.to_layer
      : point.from_layer) === terminal.layer

/**
 * Export only this routing stage's copper, using port selectors and the enclosing
 * group's local PCB frame: mm, +X right, +Y up, +Z above, right-handed. These are
 * points (translation applies); physical board layers are unchanged. The input
 * SRJ and solver traces are board-world points. Neither is mutated.
 *
 * Every exported array is validated by the saved-path importer. Routes outside
 * that API's port-anchored wire/via model produce an explicit reason, never a
 * partially replayable array. Export failure must not fail successful routing.
 */
export function getAutoroutingPhasePcbTracePaths({
  group,
  subcircuit,
  input,
  traces,
  isFanout,
}: {
  group: Pick<IGroup, "pcb_group_id" | "_computePcbGlobalTransformBeforeLayout">
  subcircuit: RoutingSubcircuit
  input: SimpleRouteJson
  traces: SimplifiedPcbTrace[]
  isFanout: boolean
}): AutoroutingPhasePcbTracePaths {
  try {
    const portsByPcbPortId = new Map<PcbPortId, Port>(
      (subcircuit.selectAll("port") as Port[])
        .filter((port) => port.pcb_port_id)
        .map((port) => [port.pcb_port_id!, port]),
    )
    const routes = traces.map((trace) => {
      if (trace.route.length < 2) {
        throw new Error("Only port-anchored wire/via routes can be saved")
      }
      return trace.route.map((point) => {
        if (point.route_type === "wire" || point.route_type === "via")
          return point
        if (point.route_type === "through_obstacle") {
          const via = getSavedViaFromObstacle({ point, subcircuit, input })
          if (via) return via
        }
        throw new Error("Only port-anchored wire/via routes can be saved")
      })
    })
    const toSavedPath = (
      route: WireOrVia[],
      terminal: SingleLayerConnectionPoint,
      port: Port,
    ) => {
      const selector = terminal.port_selector ?? port.getPortSelector()
      if (subcircuit.selectOne(selector, { type: "port" }) !== port)
        throw new Error(`PCB port selector is not unique: ${selector}`)
      const transform = inverse(getSavedPcbTracePathTransform(group, port))
      return fanoutTracePath.parse({
        connection: selector,
        route: route.map((point) => ({
          ...point,
          ...applyToPoint(transform, point),
        })),
      })
    }
    if (!isFanout) {
      const savedRoutes = routes.map((route) =>
        fanoutTracePath.shape.route.parse(route),
      )
      const contacts = getSavedPhaseRouteContacts(savedRoutes, input, (id) =>
        portsByPcbPortId.get(id)?.root?.db.pcb_port.get(id),
      )
      const paths = savedRoutes.map((route, routeIndex) => {
        const terminals = contacts
          .getRouteTerminals(routeIndex)
          .filter(
            ({ point }) =>
              point.pcb_port_id && portsByPcbPortId.has(point.pcb_port_id),
          )
        const anchor =
          terminals.find(({ point }) => touches(route[0]!, point)) ??
          terminals[0]
        if (!anchor)
          throw new Error(
            "Saved routes must connect to a PCB port in this phase",
          )
        const { point } = anchor
        return toSavedPath(
          route,
          point,
          portsByPcbPortId.get(point.pcb_port_id!)!,
        )
      })
      getValidatedCompleteSavedPaths({ group, subcircuit, paths, input })
      return { pcbTracePaths: paths }
    }

    const terminals = input.connections.flatMap(
      (connection) => connection.pointsToConnect,
    )
    const endpoints = routes.map((route) => [
      terminals.filter((terminal) => touches(route[0]!, terminal)),
      terminals.filter((terminal) => touches(route.at(-1)!, terminal, true)),
    ])
    const degreeByTerminal = new Map<SingleLayerConnectionPoint, number>()
    for (const routeEndpoints of endpoints) {
      for (const terminal of new Set(routeEndpoints.flat())) {
        degreeByTerminal.set(
          terminal,
          (degreeByTerminal.get(terminal) ?? 0) + 1,
        )
      }
    }
    const paths: z.output<typeof fanoutTracePath>[] = []
    const usedPorts = new Set<Port>()
    const remainingRoutes = new Set(routes.keys())
    // Peel off leaves so each path starts at a still-available PCB port. This
    // matches the importer's endpoint-consumption order for multi-terminal nets.
    while (remainingRoutes.size) {
      let exported = false
      for (const routeIndex of remainingRoutes) {
        for (const reverse of [false, true]) {
          // Provisional fanout exits can coincide with a source pad. Only
          // physical ports can anchor a saved path; exits are not extra ports.
          const candidates = endpoints[routeIndex]![reverse ? 1 : 0]!.filter(
            (terminal) => terminal.pcb_port_id,
          )
          if (candidates.length !== 1) continue
          const terminal = candidates[0]!
          if (!terminal.pcb_port_id || degreeByTerminal.get(terminal) !== 1)
            continue
          const port = portsByPcbPortId.get(terminal.pcb_port_id)
          if (!port || usedPorts.has(port)) continue
          const route = reverse
            ? routes[routeIndex]!.toReversed().map((point) =>
                point.route_type === "via"
                  ? {
                      ...point,
                      from_layer: point.to_layer,
                      to_layer: point.from_layer,
                    }
                  : point,
              )
            : routes[routeIndex]!
          paths.push(toSavedPath(route, terminal, port))
          usedPorts.add(port)
          remainingRoutes.delete(routeIndex)
          for (const endpoint of new Set(endpoints[routeIndex]!.flat())) {
            degreeByTerminal.set(endpoint, degreeByTerminal.get(endpoint)! - 1)
          }
          exported = true
          break
        }
      }
      if (!exported)
        throw new Error(
          "Routes contain a junction or endpoint that cannot select a unique PCB port",
        )
    }
    getSavedAutoroutingPhaseTracesFromPaths({
      group,
      subcircuit,
      paths,
      input,
      isFanout,
    })
    return { pcbTracePaths: paths }
  } catch (error) {
    return {
      pcbTracePathsUnavailableReason:
        error instanceof Error ? error.message : String(error),
    }
  }
}
