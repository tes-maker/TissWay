// Which lines of a network are already in OSM, before converting them: read once per network, shown next to each line of the list.
// A line is found as a conversion would find it to update it (ExistingRoutes): its route_id in gtfs:route_id, else its ref and network.

import { networkFromOsm } from "./detect.js";
import { ExistingRoutes } from "./existing.js";
import { latlon, zonesAround } from "./geo.js";
import { agencyNetworks } from "./naming.js";
import { routesIn } from "./osm.js";
import { selectRoutes } from "./pipeline.js";
import { networkStops } from "./platform_tags.js";
import { settings } from "./settings.js";
import { unique } from "./util.js";

const PAD_M = 300;

/** {route relations, route_masters} of the line in OSM, keys of relations. names: the network as the GTFS and as OSM name it. */
export function relationsOfLine(relations, line, names, existing = new ExistingRoutes(relations)) {
  const routes = unique(names.flatMap((name) => existing.candidates(line.mode, line.route_short_name, name, line.route_id)));
  const masters = new Set(routes.flatMap((k) => existing.parents.get(k) ?? []));
  for (const [k, o] of Object.entries(existing.masters)) {
    if (names.some((name) => ExistingRoutes.sameLine(o.tags, "route_master", line.mode, line.route_short_name, name, line.route_id))) masters.add(k);
  }
  return { routes, masters: [...masters] };
}

/** The lines of a network in OSM: {lines: route_id -> {routes, masters} (keys and names of the relations, empty when not mapped), osmName: the
 * network as OSM names it, if not as the GTFS does}. */
export async function mappedLines(feed, network, { onProgress = () => {} } = {}) {
  onProgress("GTFS stops of the network…");
  const stops = await networkStops(feed, network);
  const lines = selectRoutes(await feed.routes(), agencyNetworks(await feed.agency()), network);
  if (!stops.length) return { lines: new Map(), osmName: null };
  onProgress("Lines already in OSM…");
  const relations = await routesIn(zonesAround(stops.map(latlon), PAD_M), settings.modes);
  const osmName = networkFromOsm(network, lines, relations);
  const names = unique([network, osmName].filter(Boolean));
  const existing = new ExistingRoutes(relations);
  const named = (keys) => keys.map((key) => ({ key, name: relations[key].tags.name ?? "" }));
  return {
    osmName: osmName && osmName !== network ? osmName : null,
    lines: new Map(lines.map((line) => {
      const { routes, masters } = relationsOfLine(relations, line, names, existing);
      return [line.route_id, { routes: named(routes), masters: named(masters) }];
    })),
  };
}
