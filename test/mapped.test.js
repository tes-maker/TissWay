// The lines of a network already in OSM, shown before converting them.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { makeZip } from "./helpers.js";
import { Feed } from "../src/gtfs.js";
import { mappedLines } from "../src/mapped.js";

const GTFS = {
  "agency.txt": "agency_id,agency_name\nAG,Twisto\n",
  "routes.txt": "route_id,agency_id,route_short_name,route_type\nR1,AG,12,3\nR2,AG,13,3\nR3,AG,14,3\n",
  "trips.txt": "route_id,service_id,trip_id\nR1,S,t1\nR2,S,t2\nR3,S,t3\n",
  "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nA,A,49,1\nB,B,49.01,1\n",
  "stop_times.txt": "trip_id,stop_id,stop_sequence\nt1,A,1\nt1,B,2\nt2,B,1\nt3,A,1\n",
};
const route = (id, tags) => ({ type: "relation", id, version: 1, members: [], tags: { type: "route", route: "bus", ...tags } });
let relations, queries;
const realFetch = globalThis.fetch;
beforeEach(() => {
  queries = 0;
  relations = [
    route(30, { ref: "12", network: "Twisto", name: "Bus 12: A → B" }),
    route(31, { ref: "12", network: "Twisto", name: "Bus 12: B → A" }),
    { type: "relation", id: 40, version: 1, members: [{ type: "relation", ref: 30, role: "" }], tags: { type: "route_master", route_master: "bus", ref: "12", network: "Twisto", name: "Bus 12" } },
    route(50, { ref: "77", network: "Twisto", "gtfs:route_id": "R2" }), // found by its route_id, whatever its ref
    route(60, { ref: "14", network: "Other" }), // another network: not line 14
  ];
  globalThis.fetch = async () => {
    queries++;
    return new Response(JSON.stringify({ elements: relations }));
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

test("each line with its relations, by ref and network or by route_id; the others not mapped", async () => {
  const { lines } = await mappedLines(await Feed.open(makeZip(GTFS)), "Twisto");
  assert.deepEqual(lines.get("R1").routes.map((r) => r.key).sort(), ["r30", "r31"]);
  assert.deepEqual(lines.get("R1").masters, [{ key: "r40", name: "Bus 12" }]);
  assert.deepEqual(lines.get("R2").routes.map((r) => r.key), ["r50"]);
  assert.deepEqual(lines.get("R3"), { routes: [], masters: [] });
  assert.equal(queries, 1);
});

test("the network as OSM names it", async () => {
  for (const r of relations) r.tags.network = "Twisto Caen";
  const { lines, osmName } = await mappedLines(await Feed.open(makeZip(GTFS)), "Twisto");
  assert.equal(osmName, "Twisto Caen");
  assert.equal(lines.get("R1").routes.length, 2);
  assert.equal(lines.get("R3").routes.length, 1); // r60 is now of this network too
});
