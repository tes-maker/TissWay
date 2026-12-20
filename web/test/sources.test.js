// Where the OSM data come from: the source chosen, the next one when it fails, and the readings without Overpass.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import "./helpers.js";
import { services } from "../src/net.js";
import { parentRelations, platformsIn, readRelation, readWays, relationsWithFeedCode, routesIn } from "../src/osm.js";
import { log } from "../src/util.js";

const realFetch = globalThis.fetch, realNow = Date.now;
let calls, lines, clock = 0;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const rows = (...list) => json({ results: { bindings: list.map((r) => Object.fromEntries(Object.entries(r).map(([k, value]) => [k, { value }]))) } });
const iri = (type, id) => `https://www.openstreetmap.org/${type}/${id}`;
const mock = (handler) => {
  globalThis.fetch = async (url, init = {}) => {
    calls.push(String(url));
    return handler(String(url), init);
  };
};
const hosts = () => calls.map((u) => new URL(u).host);

beforeEach(() => {
  calls = [];
  lines = [];
  clock += 3_600_000; // the failures of the test before are forgotten
  Date.now = () => realNow() + clock;
  services.retry_ms = 1;
  services.signal = new AbortController().signal; // a new run
  log.sink = (level, m) => lines.push(`${level} ${m}`);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  services.signal = null;
  log.sink = () => {};
});

/** The OSM API over these elements, as it answers: 404 for the whole call if one id is unknown. */
const api = (elements) => (url) => {
  const m = /\/(node|way|relation)s\.json\?\w+=([\d,]+)$/.exec(url);
  const found = m[2].split(",").map((id) => elements.find((e) => e.type === m[1] && e.id === Number(id)));
  return found.includes(undefined) ? new Response("", { status: 404 }) : json({ elements: found });
};

test("the source chosen is the only one called", async () => {
  mock(() => json({ elements: [] }));
  await platformsIn([1, 2, 3, 4]);
  services.osm_source = "overpass_backup";
  await platformsIn([1, 2, 3, 4]);
  assert.deepEqual(hosts(), ["overpass-api.de", "overpass.openstreetmap.fr"]);
  mock(() => json({}, 400));
  await assert.rejects(platformsIn([1, 2, 3, 4]), /400/);
  assert.equal(calls.length, 3);
});

test("automatic: the next source when one fails, which is then left alone", async () => {
  services.osm_source = "auto";
  mock((url) => (url.includes("overpass-api.de") ? new Response("", { status: 502 }) : json({ elements: [{ type: "node", id: 1, lat: 1, lon: 2 }] })));
  assert.deepEqual(Object.keys(await platformsIn([1, 2, 3, 4])), ["n1"]);
  assert.deepEqual(hosts(), ["overpass-api.de", "overpass-api.de", "overpass.openstreetmap.fr"]);
  await platformsIn([1, 2, 3, 4]);
  assert.equal(hosts().at(-1), "overpass.openstreetmap.fr");
  assert.equal(calls.length, 4);
  assert.ok(lines.some((l) => /Overpass not available/.test(l)));
});

test("automatic: a web page answered with a 200 is a failure too, a cancelled run is not", async () => {
  services.osm_source = "auto";
  mock((url) => (url.includes("overpass") ? new Response("<p>runtime error: open64: 2 No such file</p>") : rows()));
  assert.deepEqual(await platformsIn([1, 2, 3, 4]), {});
  assert.deepEqual(hosts(), ["overpass-api.de", "overpass.openstreetmap.fr", "qlever.dev"]);
  assert.ok(lines.some((l) => l.includes("runtime error: open64")));
  clock += 3_600_000;
  calls = [];
  mock(() => { throw Object.assign(new Error("stop"), { name: "AbortError" }); });
  await assert.rejects(platformsIn([1, 2, 3, 4]), { name: "AbortError" });
  assert.equal(calls.length, 1);
});

test("QLever: platforms with the center of their way, without its nodes; the delay is told once per run", async () => {
  services.osm_source = "qlever";
  const read = api([
    { type: "node", id: 1, version: 3, lat: 1, lon: 1, tags: { highway: "bus_stop" } }, { type: "node", id: 2, version: 1, visible: false },
    { type: "way", id: 5, version: 2, nodes: [10, 11], tags: { public_transport: "platform" } },
    { type: "node", id: 10, version: 1, lat: 1, lon: 2 }, { type: "node", id: 11, version: 1, lat: 3, lon: 6 },
  ]);
  mock((url, init) => {
    if (!url.includes("qlever")) return read(url);
    assert.match(init.body, /MULTIPOLYGON\(\(\(2\.000000 1\.000000,/); // lon lat
    return rows({ s: iri("node", 1) }, { s: iri("node", 2) }, { s: iri("way", 5) });
  });
  const out = await platformsIn([1, 2, 3, 4]);
  assert.deepEqual(Object.keys(out).sort(), ["n1", "w5"]);
  assert.deepEqual(out.w5.center, [2, 4]);
  assert.equal(out.n1.version, "3");
  await platformsIn([1, 2, 3, 4]);
  assert.equal(lines.filter((l) => l.includes("a day late")).length, 1);
});

test("OSM API: an id that never existed does not cost the others", async () => {
  services.osm_source = "qlever";
  mock(api([{ type: "way", id: 1, version: 1, nodes: [7] }, { type: "way", id: 3, version: 1, nodes: [7] }, { type: "node", id: 7, version: 1, lat: 0, lon: 0 }]));
  assert.deepEqual(Object.keys(await readWays(["w1", "w2", "w3"])).sort(), ["n7", "w1", "w3"]);
});

test("QLever: routes of the modes and their route_masters", async () => {
  services.osm_source = "qlever";
  const read = api([{ type: "relation", id: 1, version: 1, members: [], tags: { route: "bus" } }, { type: "relation", id: 2, version: 1, members: [{ type: "relation", ref: 1, role: "" }], tags: {} }]);
  mock((url, init) => (!url.includes("qlever") ? read(url) : rows({ s: iri("relation", init.body.includes("osmkey:route_master") ? 2 : 1) })));
  const out = await routesIn([1, 2, 3, 4], ["bus", 'x" }']);
  assert.deepEqual(out.r2.members, [["r1", ""]]);
  assert.ok(out.r1);
});

test("QLever: feed codes of an area", async () => {
  services.osm_source = "qlever";
  mock((url, init) => (init.body.includes("?s ?p ?v") ? rows({ s: iri("relation", 4), p: "https://www.openstreetmap.org/wiki/Key:gtfs:route_id:FR-X", v: "12" }) : rows({ s: iri("relation", 4) }, { s: iri("relation", 5) })));
  assert.deepEqual((await relationsWithFeedCode([1, 2, 3, 4])).r4.tags, { "gtfs:route_id:FR-X": "12" });
});

test("parents of a split way: asked to the OSM API, never to QLever", async () => {
  services.osm_source = "qlever";
  mock((url) => json({ elements: url.includes("way/1/") ? [{ type: "relation", id: 9, version: 1, members: [{ type: "way", ref: 1, role: "" }] }] : [] }));
  assert.deepEqual(Object.keys(await parentRelations(["w1", "w2"])), ["r9"]);
  assert.ok(hosts().every((h) => h === "api.openstreetmap.org"));
});

test("a relation in full: the routes of a route_master with their members", async () => {
  services.osm_source = "qlever";
  const route = { type: "relation", id: 2, members: [{ type: "node", ref: 3, role: "stop" }], tags: { type: "route" } };
  const master = { type: "relation", id: 1, members: [{ type: "relation", ref: 2, role: "" }], tags: { type: "route_master" } };
  mock((url) => (url.endsWith("relation/1/full.json") ? json({ elements: [master, route] }) : url.endsWith("relation/2/full.json") ? json({ elements: [route, { type: "node", id: 3 }] }) : new Response("", { status: 404 })));
  assert.ok((await readRelation("1")).some((e) => e.type === "node" && e.id === 3));
  assert.deepEqual(await readRelation("8"), []);
});
