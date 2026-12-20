// OSM read without Overpass: QLever (SPARQL over the planet) finds the ids, the OSM API then gives these objects as they are now, with
// their versions, so that the file can be uploaded. Every function answers elements shaped as those of Overpass (see osm.fromOverpass).
//
// QLever can be a day late: what was added to OSM since is not found. What can be asked to the OSM API alone is (ways, nodes, parents of a way).

import { osmApi, sparql } from "./net.js";
import { unique } from "./util.js";

const KEY = "https://www.openstreetmap.org/wiki/Key:";
const PREFIXES = `PREFIX osm: <https://www.openstreetmap.org/>
PREFIX osmkey: <${KEY}>
PREFIX osmnode: <https://www.openstreetmap.org/node/>
PREFIX osmway: <https://www.openstreetmap.org/way/>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
`;
const PREFIX_OF = { node: "osmnode", way: "osmway", relation: "osmrel" };
const API_BATCH = 500; // ids per call: they are in the address, whose length is limited
const CIRCLE_SIDES = 24;

const terms = (type, ids) => ids.map((id) => `${PREFIX_OF[type]}:${id}`).join(" ");
const strings = (values) => values.map((v) => `"${v}"`).join(" ");

/** {node, way, relation}: ids of the objects ?s of a query. */
async function find(where) {
  const out = { node: [], way: [], relation: [] };
  for (const { s } of await sparql(`${PREFIXES}SELECT DISTINCT ?s WHERE { ${where} }`)) {
    const m = /\/(node|way|relation)\/(\d+)$/.exec(s);
    if (m) out[m[1]].push(m[2]);
  }
  return out;
}

// --- areas ------------------------------------------------------------------------------------------------

const ring = (points) => `((${[...points, points[0]].map(([lat, lon]) => `${lon.toFixed(6)} ${lat.toFixed(6)}`).join(",")}))`;
const boxRing = ([s, w, n, e]) => ring([[s, w], [s, e], [n, e], [n, w]]);

/** A circle as a polygon around it, never smaller. */
function circleRing([lat, lon], radius) {
  const r = radius / Math.cos(Math.PI / CIRCLE_SIDES) / 111_195, squeeze = Math.cos((lat * Math.PI) / 180);
  return ring(Array.from({ length: CIRCLE_SIDES }, (_, i) => {
    const a = (2 * Math.PI * i) / CIRCLE_SIDES;
    return [lat + r * Math.sin(a), lon + (r * Math.cos(a)) / squeeze];
  }));
}

/** The variable (?s) has a point in one of these rings. */
const within = (variable, rings) =>
  `${variable} geo:hasGeometry/geo:asWKT ?wkt . FILTER(geof:sfIntersects(?wkt, "MULTIPOLYGON(${rings.join(",")})"^^geo:wktLiteral))`;

// --- objects by id (OSM API) --------------------------------------------------------------------------------

/** The objects of a type with these ids. One id that never existed makes the API refuse the whole call: the list is then halved. */
async function byId(type, ids) {
  const list = unique(ids.map(String)), out = [];
  const read = async (part) => {
    const elements = await osmApi(`${type}s.json?${type}s=${part.join(",")}`);
    if (elements) out.push(...elements.filter((e) => e.visible !== false)); // deleted objects are answered too
    else if (part.length > 1) {
      const half = part.length >> 1;
      await read(part.slice(0, half));
      await read(part.slice(half));
    }
  };
  for (let i = 0; i < list.length; i += API_BATCH) await read(list.slice(i, i + API_BATCH));
  return out;
}

export const nodes = (ids) => byId("node", ids);

/** Ways and their nodes. */
export async function ways(ids) {
  const found = await byId("way", ids);
  return [...found, ...(await nodes(found.flatMap((w) => w.nodes || [])))];
}

/** Ways with their center, that of their bounding box as Overpass has it, without their nodes. */
export async function waysWithCenter(ids) {
  const all = await ways(ids), at = new Map(all.filter((e) => e.type === "node").map((n) => [n.id, n]));
  return all.filter((e) => e.type === "way").map((way) => {
    const points = (way.nodes || []).map((n) => at.get(n)).filter(Boolean);
    if (!points.length) return way;
    const middle = (k) => (Math.min(...points.map((p) => p[k])) + Math.max(...points.map((p) => p[k]))) / 2;
    return { ...way, center: { lat: middle("lat"), lon: middle("lon") } };
  });
}

/** Relations containing these ways. From the API although it takes a call per way: a relation missed here would be broken by the split of its way. */
export async function parentsOfWays(ids) {
  const out = [];
  for (const id of ids) out.push(...(await osmApi(`way/${id}/relations.json`) ?? []));
  return out;
}

/** A relation with all its members; for a route_master, its routes with theirs. */
export async function relationInFull(id) {
  const elements = await osmApi(`relation/${id}/full.json`) ?? [];
  const top = elements.find((e) => e.type === "relation" && String(e.id) === String(id));
  if (top?.tags?.type !== "route_master") return elements;
  const out = [...elements];
  for (const m of top.members.filter((x) => x.type === "relation")) out.push(...(await osmApi(`relation/${m.ref}/full.json`) ?? []));
  return out;
}

// --- searches (QLever, then the OSM API) ----------------------------------------------------------------------

/** Roads (ways with a highway=*) going through these nodes, without their nodes. */
export async function roadsOfNodes(ids) {
  return byId("way", (await find(`VALUES ?n { ${terms("node", ids)} } ?s osmway:member/osmway:member_id ?n ; osmkey:highway ?h .`)).way);
}

const mastersOf = async (ids, filter = "") =>
  (ids.length ? (await find(`VALUES ?r { ${terms("relation", ids)} } ?s osmrel:member/osmrel:member_id ?r ; osmkey:route_master ?m . ${filter}`)).relation : []);

/** Relations with one of these objects as a member, and their route_masters. */
export async function relationsOf(type, ids) {
  const { relation } = await find(`VALUES ?n { ${terms(type, ids)} } ?s osmrel:member/osmrel:member_id ?n .`);
  return byId("relation", [...relation, ...(await mastersOf(relation))]);
}

/** Bus stops and platforms in these boxes. */
export async function platforms(boxes) {
  const found = await find(`{ ?s osmkey:highway "bus_stop" ; a osm:node } UNION { VALUES ?t { osm:node osm:way } ?s osmkey:public_transport "platform" ; a ?t }
    ${within("?s", boxes.map(boxRing))}`);
  return [...(await nodes(found.node)), ...(await waysWithCenter(found.way))];
}

const STOP_POSITION = 'osmkey:public_transport "stop_position" ; a osm:node .';

export const stopPositions = async (boxes) => nodes((await find(`?s ${STOP_POSITION} ${within("?s", boxes.map(boxRing))}`)).node);

/** Stop_positions around these points, the roads they are on, and the nodes of these roads. */
export async function stopPositionsAround(points, radius) {
  if (!points.length) return [];
  const { node } = await find(`?s ${STOP_POSITION} ${within("?s", points.map((p) => circleRing(p, radius)))}`);
  if (!node.length) return [];
  return [...(await nodes(node)), ...(await ways((await roadsOfNodes(node)).map((w) => w.id)))];
}

/** Roads around these points, and their nodes. */
export async function roadsAround(points, radius) {
  if (!points.length) return [];
  return ways((await find(`?s osmkey:highway ?h ; a osm:way . ${within("?s", points.map((p) => circleRing(p, radius)))}`)).way);
}

/** Route relations of these modes in these boxes, and their route_masters. */
export async function routes(boxes, modes) {
  const { relation } = await find(`VALUES ?mode { ${strings(modes)} } ?s osmkey:route ?mode ; a osm:relation . ${within("?s", boxes.map(boxRing))}`);
  return byId("relation", [...relation, ...(await mastersOf(relation, `VALUES ?m { ${strings(modes)} }`))]);
}

/** Routes and route_masters of a box with their gtfs:route_id:* tags, and no other. In two steps: ten times faster for QLever than at once,
 * whose public server allows 30 s of computing per minute. */
export async function feedCodes(box) {
  const { relation } = await find(`VALUES ?t { "route" "route_master" } ?s osmkey:type ?t ; a osm:relation . ${within("?s", [boxRing(box)])}`);
  if (!relation.length) return [];
  const rows = await sparql(`${PREFIXES}SELECT ?s ?p ?v WHERE { VALUES ?s { ${terms("relation", relation)} } ?s ?p ?v . FILTER(STRSTARTS(STR(?p), "${KEY}gtfs:route_id:")) }`);
  const tags = new Map();
  for (const { s, p, v } of rows) {
    const id = Number(s.split("/").pop());
    tags.set(id, { ...tags.get(id), [p.slice(KEY.length)]: v });
  }
  return [...tags].map(([id, t]) => ({ type: "relation", id, tags: t }));
}
