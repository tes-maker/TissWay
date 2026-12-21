// The page: reads the form, calls src/, shows the log and the files to download. No logic about GTFS or OSM here.
// In the browser console, window.tissway gives access to the settings, the feed and everything computed by the last run.

import { applySettings, el, fitSecrets, initSettings, modifiedCount, setOption } from "./settings_form.js";
import { PROFILES, parseGpx, relationId, relationToGpx, runGpx } from "./src/gpx.js";
import { Feed } from "./src/gtfs.js";
import { lineToGpx } from "./src/gtfs_gpx.js";
import { mappedLines } from "./src/mapped.js";
import { agencyNetworks, slug } from "./src/naming.js";
import { clearCaches, downloadGtfs, feedUrls, services } from "./src/net.js";
import { runRoutes } from "./src/pipeline.js";
import { writeOsm } from "./src/osm.js";
import { runNetworkFix } from "./src/network_fix.js";
import { proposeShapes, shapeFile } from "./src/shape_fix.js";
import { runOperatorEdit } from "./src/operator_edit.js";
import { runPlatforms } from "./src/platform_tags.js";
import { applyPriority, closeNetworks, keepNetworkApart, listRefs, mergeNetworks, priorityRows, removeRef, restoreRef, sharedPlatforms } from "./src/ref_review.js";
import { buildList, loadNetworks, refKey } from "./src/ptna.js";
import { settings } from "./src/settings.js";
import { log, sortedBy, summaryText } from "./src/util.js";
import { renameInFile } from "./src/via.js";

const $ = (id) => document.getElementById(id);
const FEED_STORE = "tissway.feed";

const state = { mode: "gtfs", gpx: null, feed: null, viaFile: null, loading: false, routes: [], networks: new Map(), line: null, controller: null, urls: [], warnings: 0 };
window.tissway = { state, settings, services, log };

// --- log --------------------------------------------------------------------------------------------------

log.sink = (level, message) => {
  const journal = $("journal");
  const atEnd = journal.scrollHeight - journal.scrollTop - journal.clientHeight < 40;
  journal.append(Object.assign(document.createElement("li"), { className: level, textContent: message }));
  if (atEnd) journal.scrollTop = journal.scrollHeight;
  if (level === "warn" || level === "error") {
    state.warnings++;
    showWarningCount();
  }
};

function showWarningCount() {
  $("warning-count").textContent = state.warnings;
  $("warning-count").hidden = !state.warnings;
}

// --- running a task ---------------------------------------------------------------------------------------

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

/** The parts of the box that depend on what is loaded and on what is running. */
function refresh() {
  const busy = Boolean(state.controller), gpx = state.mode === "gpx";
  const ready = gpx ? Boolean(state.gpx) : Boolean(state.feed || state.viaFile);
  $("source").hidden = gpx || ready || state.loading;
  $("gtfs-load").disabled = busy;
  $("chip").hidden = gpx || !ready;
  $("chip-change").disabled = busy;
  $("loading").hidden = gpx || !state.loading;
  $("options").hidden = gpx || !state.feed;
  $("via").hidden = gpx || !state.viaFile;
  $("gpx").hidden = !gpx;
  $("gpx-source").hidden = Boolean(state.gpx);
  $("gpx-chip").hidden = !state.gpx;
  $("gpx-options").hidden = !state.gpx;
  for (const part of document.querySelectorAll("[data-mode]")) part.hidden = part.dataset.mode !== state.mode;
  $("action").hidden = !ready || busy;
  $("working").hidden = !busy || state.loading;
  // during a run, only Cancel acts on it: what it reads must not change under it
  for (const part of document.querySelectorAll("[data-lock]")) {
    part.inert = busy;
    part.classList.toggle("locked", busy);
  }
  $("settings-locked").hidden = !busy;
  refreshFix();
  refreshConvert();
}

/** Run fn with the Cancel button and the log; every error ends up in the log and on the page, nothing is swallowed. */
async function task(fn) {
  if (state.controller) return;
  applySettings(); // what a previous run detected does not carry over
  state.controller = new AbortController();
  state.warningsBefore = state.warnings;
  services.signal = state.controller.signal;
  showError("");
  refresh();
  $("working").scrollIntoView({ block: "nearest" }); // Cancel, the only control left, stays in sight below a long list of lines
  const started = Date.now();
  try {
    await fn();
    log.info(`Done in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (e) {
    if (e.name === "AbortError") log.warn("Cancelled");
    else {
      log.sink("error", e.message);
      log.debug(e.stack || "");
      console.error(e);
      showError(e.message);
    }
  } finally {
    $("progress").textContent = "";
    state.controller = null;
    services.signal = null;
    refresh();
  }
}

const progress = (message) => { $("progress").textContent = message; };

/** Show the files to download, and what the run found. */
function showResult({ files, preview = null, summary = {}, detected = [] }) {
  for (const url of state.urls) URL.revokeObjectURL(url);
  state.urls = [];
  $("downloads").replaceChildren(...files.map(({ name, text, type }) => {
    const a = el("a", { className: "download", href: URL.createObjectURL(new Blob([text], { type })), download: name, textContent: `Download ${name} (${Math.max(1, Math.round(text.length / 1024))} KB)` });
    state.urls.push(a.href);
    return a;
  }));
  $("summary").textContent = summaryText(summary);
  const warnings = state.warnings - state.warningsBefore;
  $("show-warnings").textContent = `${warnings} warning${warnings > 1 ? "s" : ""} to check`;
  $("show-warnings").hidden = !warnings;
  $("detected").replaceChildren(...detected.flatMap(([k, v]) => [el("dt", { textContent: k }), el("dd", { textContent: v })]));
  $("detected-box").hidden = !detected.length;
  $("preview-box").hidden = preview === null;
  $("preview").value = preview ?? "";
  $("show-refs").hidden = !state.review;
  $("result").hidden = false;
  $("result").focus({ preventScroll: true });
  $("result").scrollIntoView({ block: "nearest" });
}

/** The window before the download, when the file has shared stops or refs that were corrected or are to check. */
function offerReview(review, show) {
  state.review = review;
  state.showReviewed = show;
  show();
  if (closeNetworks(review).length || review.order.length > 1 || review.corrected.length || review.toCheck.length || listRefs(review).some((r) => r.reason)) openReview();
}

function fillList(id, items) {
  $(id).replaceChildren(...items.map((text) => el("li", { textContent: text })));
  $(`${id}-box`).hidden = !items.length;
  $(`${id}-count`).textContent = items.length;
}

function showReview() {
  const { order, corrected, toCheck } = state.review;
  showMerges();
  $("ref-priority").hidden = order.length < 2;
  $("ref-order").replaceChildren(...priorityRows(state.review).map((row, i) => {
    const { network } = row;
    const li = el("li");
    const move = (label, step, disabled) => {
      const button = el("button", { type: "button", className: "small", textContent: label, disabled, ariaLabel: `Move ${network} ${step < 0 ? "up" : "down"}` });
      button.addEventListener("click", () => moveNetwork(i, step));
      return button;
    };
    li.append(el("b", { className: "ref-rank", textContent: i + 1, ariaHidden: "true" }),
      el("span", {}, el("b", { textContent: network }), el("small", {}, ...priorityEffect(row))),
      move("↑", -1, i === 0), move("↓", 1, i === order.length - 1));
    return li;
  }));
  showExample();
  fillList("ref-corrected", corrected);
  fillList("ref-check", toCheck);
  showShared();
  showRefRows();
}

const code = (text) => el("code", { textContent: text });

/** The networks with very close names, each with its question. */
function showMerges() {
  const pairs = closeNetworks(state.review);
  $("ref-merge").hidden = !pairs.length;
  $("ref-merges").replaceChildren(...pairs.map(({ keep, drop, keepCount, dropCount }) => {
    const answer = (label, ariaLabel, action) => {
      const button = el("button", { type: "button", className: "small", textContent: label, ariaLabel });
      button.addEventListener("click", () => {
        action();
        showReview();
      });
      return button;
    };
    return el("li", {},
      el("span", {}, el("b", { textContent: `${keep} / ${drop}` }), el("small", { textContent: `${keep} on ${keepCount} object${keepCount === 1 ? "" : "s"}, ${drop} on ${dropCount}` })),
      answer("Yes", `Merge ${drop} into ${keep}`, () => {
        mergeNetworks(state.review, keep, drop);
        state.reviewChanged = true;
        if (settings.stop_owners.includes(drop)) state.reviewMoved = true;
      }),
      answer("No", `Keep ${drop} and ${keep} apart`, () => keepNetworkApart(state.review, drop)));
  }));
}

/** What the order gives a network, as nodes: "ref on 34 of 40 shared stops, ref:Nomad on the other 6". */
function priorityEffect({ tag, shared, holds }) {
  const stops = shared === 1 ? "its shared stop" : shared === 2 ? "both shared stops" : `all ${shared} shared stops`;
  if (holds === shared) return [code("ref"), ` on ${stops}`];
  if (!holds) return [code(tag), ` on ${stops}`];
  return [code("ref"), ` on ${holds} of ${shared} shared stops, `, code(tag), ` on the other${shared - holds === 1 ? "" : "s"}`];
}

/** A real stop of the file, to see what the order does. */
function showExample() {
  const example = sharedPlatforms(state.review).map((p) => ({ ...p, refs: p.refs.filter(([k]) => k.startsWith("ref")) })).find((p) => p.refs.length > 1);
  $("ref-example").hidden = !example;
  if (example) $("ref-example").replaceChildren("Example, ", el("b", { textContent: example.name }), ": ", ...example.refs.flatMap(([k, v], i) => [...(i ? [", "] : []), code(`${k}=${v}`)]));
}

function showShared() {
  fillList("ref-shared", sharedPlatforms(state.review).map(({ key, name, refs }) => `${name} (${key}): ${refs.map(([k, v]) => `${k}=${v}`).join(", ") || "no ref"}`));
}

const MAX_REF_ROWS = 200; // the Platforms format can give thousands of refs: the search narrows them

function refRow(row, label, action) {
  const li = el("li");
  const text = el("span", { textContent: `${row.name} (${row.platform}): ${row.tag}=${row.value}` });
  if (row.reason) text.append(el("small", { textContent: row.reason }));
  const button = el("button", { type: "button", className: "small", textContent: label, ariaLabel: `${label} ${row.tag}=${row.value} of ${row.name}` });
  button.addEventListener("click", () => {
    action(state.review, row);
    state.reviewChanged = true;
    showShared();
    showRefRows();
  });
  li.append(text, button);
  return li;
}

/** The obsolete refs proposed, or all of them, and those removed. */
function showRefRows() {
  const rows = listRefs(state.review), proposed = rows.filter((r) => r.reason);
  const words = $("ref-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = ($("ref-show-all").checked ? rows : proposed).filter((r) => words.every((w) => `${r.name} ${r.platform} ${r.tag} ${r.value}`.toLowerCase().includes(w)));
  $("ref-obsolete-box").hidden = !rows.length && !state.review.removed.length;
  $("ref-obsolete-count").textContent = proposed.length;
  $("ref-remove-all").hidden = !proposed.length;
  $("ref-obsolete-hint").textContent = [proposed.length ? "Proposed from the GTFS, nothing is removed until you ask." : "The GTFS shows no obsolete ref. Those of other networks cannot be judged: show every ref to remove one by hand.",
    shown.length > MAX_REF_ROWS ? `First ${MAX_REF_ROWS} of ${shown.length}: search to narrow them.` : ""].filter(Boolean).join(" ");
  $("ref-rows").replaceChildren(...shown.slice(0, MAX_REF_ROWS).map((row) => refRow(row, "Remove", removeRef)));
  $("ref-removed").replaceChildren(...state.review.removed.map((row) => {
    const li = refRow(row, "Restore", restoreRef);
    li.classList.add("removed");
    return li;
  }));
}

function moveNetwork(i, step) {
  const order = [...state.review.order];
  [order[i], order[i + step]] = [order[i + step], order[i]];
  applyPriority(state.review, order);
  state.reviewMoved = true;
  state.reviewChanged = true;
  showReview();
}

function openReview() {
  showReview();
  $("ref-dialog").showModal();
}

/** The window is closed: the file follows what it shows, and the order chosen is kept for the next conversions. */
function closeReview() {
  if (Object.keys(state.review.decisions).length) {
    setOption("network_merges", { ...settings.network_merges, ...state.review.decisions });
    state.review.decisions = {};
  }
  if (state.reviewMoved) {
    const { order } = state.review;
    setOption("stop_owners", order); // resets what the run detected: the review has kept what it needs
    log.info(`Ref priority: ${order.join(" > ")}`);
  }
  if (state.reviewChanged) state.showReviewed();
  state.reviewMoved = state.reviewChanged = false;
}

function hideResult() {
  state.review = state.showReviewed = null;
  $("result").hidden = true;
  showError("");
}

// --- GTFS -------------------------------------------------------------------------------------------------

const mb = (n) => `${(n / 1e6).toFixed(0)} MB`;

async function downloadFeed(id) {
  const { urls, name } = await feedUrls(id);
  if (name) log.info(name);
  const bar = $("gtfs-progress");
  bar.removeAttribute("value");
  let lastError;
  for (const url of urls) {
    try {
      return await downloadGtfs(url, {
        onProgress: (received, total) => {
          if (total) Object.assign(bar, { value: received, max: total });
          $("gtfs-status").textContent = `Downloading: ${mb(received)}${total ? ` of ${mb(total)}` : ""}`;
        },
      });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      lastError = e;
      log.warn(`${url}: ${e.message}`);
    }
  }
  throw new Error(`Feed not available (${lastError?.message}). Download the .zip yourself and choose it as a file.`);
}

/** Load a GTFS feed from a file or from its Mobility Database ID. */
async function loadGtfs(file, id) {
  reset();
  state.loading = true;
  $("gtfs-status").textContent = "Loading the feed…";
  refresh();
  try {
    const blob = file || (await downloadFeed(id));
    state.feed = await Feed.open(blob);
    window.tissway.feed = state.feed;
    await showNetworks();
    const n = state.routes.length;
    $("chip-name").textContent = file ? file.name : id;
    $("chip-info").textContent = `${mb(blob.size)} · ${n} line${n === 1 ? "" : "s"} · ${state.networks.size} network${state.networks.size === 1 ? "" : "s"}`;
    log.info(`Feed loaded: ${n} ${settings.modes.join("/")} line(s), ${state.networks.size} network(s)`);
  } finally {
    state.loading = false;
  }
}

function loadById() {
  const id = $("gtfs-id").value.trim();
  if (!id) {
    showError("Enter a Mobility Database ID, or choose a file.");
    return;
  }
  try {
    localStorage.setItem(FEED_STORE, id);
  } catch { /* storage unavailable */ }
  task(() => loadGtfs(null, id));
}

/** A file was chosen or dropped: a GTFS archive is loaded at once, an .osm file goes to the "via" tool. */
function takeFile(file) {
  if (!file || state.controller) return;
  if (/\.(osm|xml)$/i.test(file.name)) {
    reset();
    state.viaFile = file;
    $("chip-name").textContent = file.name;
    $("chip-info").textContent = "Adds “via …” to route relations sharing a name";
    refresh();
  } else if (/\.zip$/i.test(file.name)) task(() => loadGtfs(file));
  else showError(`${file.name}: choose a GTFS .zip or an .osm file.`);
}

/** Back to the start: nothing loaded, nothing shown. */
function reset() {
  state.feed = window.tissway.feed = window.tissway.last = null;
  state.viaFile = null;
  state.line = null;
  $("file-input").value = "";
  $("line-filter").value = "";
  hideResult();
  refresh();
}

/** Networks of the GTFS with at least one line of settings.modes, in the select. */
async function showNetworks() {
  const select = $("network");
  const previous = select.value;
  select.replaceChildren();
  state.routes = [];
  state.networks = new Map();
  if (state.feed) {
    const networks = agencyNetworks(await state.feed.agency());
    state.routes = (await state.feed.routes()).filter((r) => settings.modes.includes(r.mode));
    for (const r of state.routes) {
      const name = networks[r.agency_id]?.network ?? (r.agency_id || "GTFS");
      r.networkName = name;
      state.networks.set(name, (state.networks.get(name) || 0) + 1);
    }
  }
  const names = [...state.networks.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of names) select.add(new Option(`${name} (${state.networks.get(name)} line${state.networks.get(name) > 1 ? "s" : ""})`, name));
  if (!names.length) select.add(new Option("No line for these modes", ""));
  if (names.includes(previous)) select.value = previous;
  select.disabled = !names.length;
  showFixNetworks();
  showLines();
  checkMapped();
}

/** The networks of the feed for the correction of a whole network (Settings), the one of the converter first selected. */
function showFixNetworks() {
  const select = $("fix-network"), previous = select.value;
  select.replaceChildren(...[...$("network").options].filter((o) => o.value).map((o) => new Option(o.text, o.value)));
  select.value = [...select.options].some((o) => o.value === previous) ? previous : $("network").value;
  const shape = $("shape-network"), before = shape.value;
  shape.replaceChildren(...[...select.options].map((o) => new Option(o.text, o.value)));
  shape.value = [...shape.options].some((o) => o.value === before) ? before : select.value;
  refreshFix();
}

function refreshFix() {
  const usable = Boolean(state.feed && $("fix-network").value);
  $("fix-no-feed").hidden = usable;
  $("fix-network").disabled = !usable;
  $("fix-open").disabled = !usable || Boolean(state.controller);
  $("shape-no-feed").hidden = Boolean(state.feed && $("shape-network").value);
  $("shape-network").disabled = !state.feed || !$("shape-network").options.length;
  $("shape-open").disabled = !state.feed || !$("shape-network").value || Boolean(state.controller);
}

const networkRoutes = () => state.routes.filter((r) => r.networkName === $("network").value);

function visibleRoutes() {
  const words = $("line-filter").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return networkRoutes().filter((r) => {
    const text = `${r.route_short_name} ${r.route_long_name}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

const HEX = /^[0-9A-Fa-f]{6}$/;

function lineRow(r) {
  const label = el("label", { className: "line" });
  const badge = el("b", { className: "badge", textContent: r.route_short_name || "—" });
  if (HEX.test(r.route_color)) {
    badge.style.background = `#${r.route_color}`;
    badge.style.borderColor = `#${r.route_color}`;
    badge.style.color = HEX.test(r.route_text_color) ? `#${r.route_text_color}` : "#000";
  }
  label.append(el("input", { type: "checkbox", role: "switch", value: r.route_id, checked: r.route_id === state.line }), badge, el("span", { className: "long-name", textContent: r.route_long_name }), osmState(r));
  return label;
}

// --- lines already in OSM ---------------------------------------------------------------------------------

const OSM_RELATION = "https://www.openstreetmap.org/relation/";
const mapping = { key: null, lines: null, osmName: null, error: "" }; // key: feed, network and modes shown, checked or being checked
const mappedOf = new WeakMap(); // feed -> Map "network|modes" -> {lines, osmName}: a network already checked is not read again

/** What OSM has of a line, at the end of its row: a link to its route_master (else its first route), or "Not in OSM". */
function osmState(r) {
  const found = mapping.lines?.get(r.route_id);
  if (!found) return el("span", { className: "in-osm" });
  const { routes, masters } = found;
  if (!routes.length && !masters.length) return el("span", { className: "in-osm", textContent: "Not in OSM" });
  const target = masters[0] ?? routes[0];
  const link = el("a", { className: "in-osm", href: `${OSM_RELATION}${target.key.slice(1)}`, target: "_blank", rel: "noopener",
    textContent: `In OSM · ${routes.length} route${routes.length === 1 ? "" : "s"}`,
    title: [...masters.map((m) => `route_master ${m.key}: ${m.name}`), ...routes.map((m) => `${m.key}: ${m.name}`)].join("\n") });
  link.addEventListener("click", (e) => e.stopPropagation()); // opens the relation, does not turn the line on
  return link;
}

/** The line under the list: how many are in OSM, or what is going on. */
function showMappingStatus() {
  const status = $("lines-osm");
  if (mapping.error) {
    status.replaceChildren(`Lines already in OSM not known: ${mapping.error} `, recheckButton());
  } else if (mapping.lines) {
    const all = networkRoutes().filter((r) => mapping.lines.has(r.route_id));
    const done = all.filter((r) => mapping.lines.get(r.route_id).routes.length || mapping.lines.get(r.route_id).masters.length).length;
    status.replaceChildren(`${done} of ${all.length} line${all.length === 1 ? "" : "s"} already in OSM${mapping.osmName ? ` (network=${mapping.osmName})` : ""}. `, recheckButton());
  } else status.textContent = mapping.key ? "Looking for the lines already in OSM…" : "";
}

const recheckButton = () => {
  const button = el("button", { type: "button", className: "link", textContent: "Check again" });
  button.addEventListener("click", () => checkMapped(true));
  return button;
};

/** Read from OSM which lines of the selected network are mapped, once per feed and network unless again. Never in the way of a run: it waits
 * for none, and a run cancelled stops it too. */
async function checkMapped(again = false) {
  const network = $("network").value, feed = state.feed, modes = settings.modes.join();
  const key = feed && network ? [feed, network, modes] : null;
  if (!key) {
    Object.assign(mapping, { key: null, lines: null, error: "" });
    return showMappingStatus();
  }
  if (!again && mapping.key?.[0] === feed && mapping.key[1] === network && mapping.key[2] === modes) return;
  if (!mappedOf.has(feed)) mappedOf.set(feed, new Map());
  const known = mappedOf.get(feed), id = `${network}|${modes}`;
  Object.assign(mapping, { key, lines: null, osmName: null, error: "" }, again ? {} : known.get(id));
  showLines();
  if (mapping.lines) return;
  try {
    const { lines, osmName } = await mappedLines(feed, network);
    known.set(id, { lines, osmName });
    if (mapping.key !== key) return; // another network chosen meanwhile
    Object.assign(mapping, { lines, osmName });
    log.info(`Network ${network}: ${[...lines.values()].filter((l) => l.routes.length || l.masters.length).length} of ${lines.size} line(s) already in OSM`);
  } catch (e) {
    if (mapping.key !== key) return;
    mapping.error = e.name === "AbortError" ? "cancelled." : e.message;
    log.warn(`Lines already in OSM not known (${mapping.error})`);
  }
  showLines();
}

function showLines() {
  $("lines").replaceChildren(...sortedBy(visibleRoutes(), refKey).map(lineRow));
  showMappingStatus();
  refreshConvert();
}

const checkedLine = () => networkRoutes().find((r) => r.route_id === state.line);
const format = () => document.querySelector("[name=format]:checked").value;
const operatorTargets = () => ({ routes: $("operator-routes").checked, platforms: $("operator-platforms").checked, stops: $("operator-stops").checked });

/** What the button says for the Operator format, and whether it can do it yet. */
function operatorLabel(line) {
  const operator = $("operator-value").value.trim(), action = $("operator-action").value, next = $("operator-new").value.trim();
  if (!line) return { text: "Turn on a line", ready: false };
  if (!operator) return { text: "Enter an operator", ready: false };
  if (action === "change" && !next) return { text: "Enter the new operator", ready: false };
  if (!Object.values(operatorTargets()).some(Boolean)) return { text: "Choose what to change", ready: false };
  const name = line.route_short_name || line.route_long_name;
  const text = { add: `Add ${operator} to line ${name}`, remove: `Remove ${operator} from line ${name}`, change: `Change ${operator} to ${next} on line ${name}` };
  return { text: text[action], ready: true };
}

/** The label of the big button says what it will do, and why it cannot yet. */
function refreshConvert() {
  const button = $("convert");
  if (state.mode === "gpx") {
    const profile = PROFILES[gpxProfile()];
    $("gpx-profile-hint").textContent = PROFILE_HINTS[gpxProfile()];
    button.textContent = `Convert the track to a ${profile.label.toLowerCase()} route (.osm)`;
    button.disabled = !state.gpx;
    return;
  }
  if (state.viaFile) {
    button.textContent = "Add “via” to the names";
    button.disabled = false;
    return;
  }
  const line = checkedLine();
  const action = $("operator-action").value, operator = operatorLabel(line);
  $("operator-new-box").hidden = action !== "change";
  $("operator-value-label").textContent = action === "change" ? "Current operator" : "Operator";
  const labels = {
    routes: line ? `Convert line ${line.route_short_name || line.route_long_name} to .osm` : "Turn on a line",
    platforms: "Convert the platforms to .osm",
    ptna: "Create the PTNA list",
    operator: operator.text,
    gpx: line ? `Download the traces of line ${line.route_short_name || line.route_long_name} (.gpx)` : "Turn on a line",
  };
  button.textContent = labels[format()];
  button.disabled = !$("network").value || (["routes", "gpx"].includes(format()) && !line) || (format() === "operator" && !operator.ready);
}

// --- GPX --------------------------------------------------------------------------------------------------

const gpxProfile = () => document.querySelector("[name=profile]:checked").value;

/** What adapting the path does for each profile. */
const PROFILE_HINTS = {
  hiking: "Footpaths, tracks and trails, mountain paths included, rather than roads.",
  foot: "Pavements, footways and pedestrian streets; no mountain paths.",
  bicycle: "Cycleways and cycle lanes first: the cycleway beside the road rather than the road, quiet streets otherwise.",
  road_bike: "Cycleways and quiet roads, paved surfaces only.",
  mtb: "Tracks and paths open to bikes, unpaved surfaces welcome.",
};

/** A GPX file was chosen or dropped: read at once, converted with the button. */
async function takeGpx(file) {
  if (!file || state.controller) return;
  hideResult();
  try {
    const text = await file.text();
    const track = parseGpx(text);
    state.gpx = { file, text, track };
    $("gpx-name").textContent = track.name || file.name;
    $("gpx-info").textContent = `${file.name} · ${track.points.length} points`;
    $("gpx-route-name").placeholder = track.name || "name of the route";
  } catch (e) {
    showError(`${file.name}: ${e.message}`);
  }
  refresh();
}

function resetGpx() {
  state.gpx = null;
  $("gpx-input").value = "";
  $("gpx-route-name").value = "";
  $("gpx-route-name").placeholder = "from the GPX";
  hideResult();
  refresh();
}

/** The path of an OSM relation (a bus line, a hiking trail, a route_master) as a GPX. */
function extractRelation() {
  if (!relationId($("relation-id").value)) {
    showError("Enter the id of an OSM relation, or a link to it.");
    return;
  }
  hideResult();
  task(async () => {
    const { gpx, filename, summary } = await relationToGpx($("relation-id").value, { onProgress: progress });
    showResult({ files: [{ name: filename, text: gpx, type: "application/gpx+xml" }], summary });
  });
}

async function exportGpx() {
  const { file, text } = state.gpx;
  const result = await runGpx(text, {
    profile: gpxProfile(), adapt: $("gpx-adapt").checked, name: $("gpx-route-name").value, ref: $("gpx-ref").value,
    level: $("gpx-level").value, fileName: file.name, onProgress: progress,
  });
  window.tissway.last = result.state;
  showResult({ files: [osmFile(result.filename, result.xml), { name: result.gpxName, text: result.gpx, type: "application/gpx+xml" }], summary: result.summary });
}

// --- exports ----------------------------------------------------------------------------------------------

const osmFile = (name, text) => ({ name, text, type: "application/xml" });
const selectedNetwork = () => {
  const network = $("network").value;
  if (!network) throw new Error("Choose a network first.");
  return network;
};

const selectedLine = () => {
  const line = checkedLine();
  if (!line) throw new Error("Turn on a line.");
  return line;
};

async function exportRoutes() {
  const network = selectedNetwork();
  const line = selectedLine();
  const result = await runRoutes(state.feed, { network, ref: line.route_id, onProgress: progress });
  window.tissway.last = result.state;
  offerReview(result.review, () => showResult({ files: [osmFile(result.filename, writeOsm(result.review.obj))], summary: result.summary, detected: result.detected }));
}

async function exportPlatforms() {
  const result = await runPlatforms(state.feed, { network: selectedNetwork(), max_m: Number($("platforms-distance").value) || 30, onProgress: progress });
  offerReview(result.review, () => showResult({ files: [osmFile(result.filename, writeOsm(result.review.obj)), { name: result.csvName, text: result.csv, type: "text/csv" }], summary: result.summary, detected: result.detected }));
}

async function exportPtna() {
  const network = selectedNetwork();
  progress("Reading the feed, towns of the termini…");
  const input = $("ptna-input").value;
  const networks = await loadNetworks(state.feed);
  const [lines, report] = await buildList(state.feed, network, {
    inputLines: input.trim() ? input.split(/\r?\n/) : null,
    title: $("ptna-title").value.trim() || null,
    operator: $("ptna-operator").value.trim() || null,
    refGtfs: $("ptna-ref").checked,
  });
  log.info(`Network ${network}: ${networks.get(network).length} lines in the GTFS`);
  for (const message of report) log.info(`  ${message}`);
  if (!report.length) log.info("  no change");
  const text = `${lines.join("\n")}\n`;
  showResult({ files: [{ name: `ptna_${slug($("ptna-title").value.trim() || network)}.txt`, text, type: "text/plain" }], preview: text, summary: { lines: networks.get(network).length } });
}

async function exportOperator() {
  const network = selectedNetwork();
  const line = selectedLine();
  const { xml, filename, summary } = await runOperatorEdit(state.feed, { network, routeId: line.route_id, operator: $("operator-value").value, newOperator: $("operator-new").value, action: $("operator-action").value, targets: operatorTargets(), onProgress: progress });
  showResult({ files: [osmFile(filename, xml)], summary });
}

async function exportLineGpx() {
  selectedNetwork();
  const { files, summary } = await lineToGpx(state.feed, selectedLine(), { onProgress: progress });
  showResult({ files, summary });
}

function openFix() {
  $("fix-title").textContent = `Correct all of ${$("fix-network").value}?`;
  $("fix-dialog").returnValue = "";
  $("fix-dialog").showModal();
}

/** The window is closed: confirmed, the run shows on the Converter page, with its progress, its log and its file. */
function closeFix() {
  if ($("fix-dialog").returnValue !== "confirm") return;
  const network = $("fix-network").value;
  hideResult();
  selectView("generate");
  task(async () => {
    const { xml, filename, summary, detected } = await runNetworkFix(state.feed, { network, onProgress: progress });
    showResult({ files: [osmFile(filename, xml)], summary, detected });
  });
}

// --- shape_ids of a network ---------------------------------------------------------------------------------

const SHAPE_STATUS = { changed: "obsolete", added: "none mapped", unknown: "no ref_trips trip in this feed", noshape: "trips without shape", same: "up to date" };

function showShapeRows() {
  const { plan, chosen } = state.shapes, all = $("shape-show-all").checked;
  const editable = (r) => ["changed", "added"].includes(r.status);
  $("shape-rows").replaceChildren(...plan.rows.filter((r) => all || r.status !== "same").map((r) => {
    const li = document.createElement("li");
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: chosen.has(r.key), disabled: !editable(r) });
    box.addEventListener("change", () => { box.checked ? chosen.add(r.key) : chosen.delete(r.key); countShapes(); });
    const text = document.createElement("span");
    text.textContent = ` ${r.name} (${r.key}) — ${SHAPE_STATUS[r.status]}${editable(r) ? `: ${r.old.join(";") || "(nothing)"} → ${r.fresh.join(";")}` : ""}`;
    li.append(box, text);
    return li;
  }));
  countShapes();
}

function countShapes() {
  const { chosen } = state.shapes;
  $("shape-confirm").disabled = !chosen.size;
  $("shape-confirm").textContent = `Generate the file (${chosen.size} relation${chosen.size === 1 ? "" : "s"})`;
}

function openShapes() {
  const network = $("shape-network").value;
  hideResult();
  selectView("generate");
  task(async () => {
    const plan = await proposeShapes(state.feed, { network, onProgress: progress });
    const proposed = plan.rows.filter((r) => ["changed", "added"].includes(r.status));
    state.shapes = { plan, chosen: new Set(proposed.filter((r) => r.status === "changed").map((r) => r.key)) };
    $("shape-hint").textContent = `${plan.network}: ${plan.total} route relations in OSM, ${plan.withoutTrips} without ref_trips (not checkable). Tag ${plan.tag}. Obsolete ones are selected; relations with no shape_id yet are listed, not selected.`;
    $("shape-show-all").checked = false;
    if (!plan.rows.length) throw new Error("No relation of this network has ref_trips: nothing to check.");
    showShapeRows();
    $("shape-dialog").returnValue = "";
    $("shape-dialog").showModal();
  });
}

function closeShapes() {
  if ($("shape-dialog").returnValue !== "confirm") return;
  try {
    const { xml, filename, summary } = shapeFile(state.shapes.plan, state.shapes.chosen);
    showResult({ files: [osmFile(filename, xml)], summary });
  } catch (e) {
    showError(e.message);
  }
}

async function exportVia() {
  const file = state.viaFile;
  const { xml, changes, warnings } = await renameInFile(await file.text(), $("via-prefix").value);
  for (const [, name] of changes) log.info(name);
  for (const w of warnings) log.warn(w);
  log.info(`${changes.length} relation(s) renamed`);
  showResult({ files: [osmFile(file.name.replace(/(\.\w+)?$/, "_renamed.osm"), xml)], summary: { renamed: changes.length } });
}

// --- events -----------------------------------------------------------------------------------------------

// --- address ----------------------------------------------------------------------------------------------
//
// Each tab has its address: …/gtfs, …/gpx, …/settings. A static host has no file there: 404.html sends them to the site as ?view=,
// and the address is put back.

const PAGES = { generate: "gtfs", gpx: "gpx", settings: "settings" };
const VIEWS = Object.fromEntries(Object.entries(PAGES).map(([view, page]) => [page, view]));

/** Folder of the site: the address without its tab ("/TissWay/"). */
const siteBase = () => location.pathname.replace(/(?:index\.html|gtfs|gpx|settings)\/?$/, "");

/** The tab the address asks for, the converter by default. */
function viewFromAddress() {
  const asked = new URLSearchParams(location.search).get("view") ?? /([^/]*)\/?$/.exec(location.pathname)[1];
  return VIEWS[asked] ?? "generate";
}

/** The address of the tab shown: a new entry in the history when the user changes tab, else the same one corrected. */
function showAddress(name, push) {
  const url = `${siteBase()}${PAGES[name]}${location.hash}`;
  if (url === `${location.pathname}${location.hash}` && !location.search) return;
  history[push ? "pushState" : "replaceState"]({ view: name }, "", url);
}

function selectView(name, { push = true } = {}) {
  // during a run, its page stays the one of the converter: the run shows there
  if (state.controller && name !== "settings") name = state.mode === "gpx" ? "gpx" : "generate";
  showAddress(name, push);
  for (const b of document.querySelectorAll("[data-view]")) {
    if (b.dataset.view === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  $("view-generate").hidden = name === "settings";
  $("view-settings").hidden = name !== "settings";
  const mode = name === "gpx" ? "gpx" : name === "generate" ? "gtfs" : state.mode;
  if (mode !== state.mode) {
    state.mode = mode;
    hideResult();
  }
  refresh();
  if (name === "settings") fitSecrets();
  scrollTo(0, 0);
}

/** The settings also on the converter. */
function showOptions() {
  $("split-roundabouts").checked = settings.split_roundabouts;
  $("stop-refs-from-gtfs").checked = settings.stop_refs_from_gtfs;
}

function showSettingsCount() {
  $("settings-count").textContent = modifiedCount();
  $("settings-count").hidden = !modifiedCount();
}

const EXPORTS = { routes: exportRoutes, platforms: exportPlatforms, ptna: exportPtna, operator: exportOperator, gpx: exportLineGpx };

function convert() {
  hideResult();
  task(state.mode === "gpx" ? exportGpx : state.viaFile ? exportVia : EXPORTS[format()]);
}

function wire() {
  for (const b of document.querySelectorAll("[data-view]")) b.addEventListener("click", () => selectView(b.dataset.view));
  addEventListener("popstate", () => selectView(viewFromAddress(), { push: false }));
  $("gtfs-load").addEventListener("click", loadById);
  $("gtfs-id").addEventListener("keydown", (e) => { if (e.key === "Enter") loadById(); });
  $("file-input").addEventListener("change", (e) => takeFile(e.target.files[0]));
  $("chip-change").addEventListener("click", reset);
  $("convert").addEventListener("click", convert);
  $("cancel").addEventListener("click", () => state.controller?.abort());
  $("cancel-load").addEventListener("click", () => state.controller?.abort());
  $("settings-cancel").addEventListener("click", () => state.controller?.abort());
  $("again").addEventListener("click", () => {
    if (state.mode === "gpx") resetGpx();
    else reset();
    scrollTo(0, 0);
  });
  $("show-warnings").addEventListener("click", () => {
    $("log-box").open = true;
    $("only-warnings").checked = true;
    $("journal").classList.add("only-warnings");
    $("log-box").scrollIntoView({ block: "nearest" });
  });

  for (const [id, take] of [["drop", takeFile], ["gpx-drop", takeGpx]]) {
    const drop = $(id);
    for (const type of ["dragenter", "dragover"]) {
      drop.addEventListener(type, (e) => {
        e.preventDefault();
        drop.classList.add("over");
      });
    }
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      take(e.dataTransfer.files[0]);
    });
  }
  $("gpx-input").addEventListener("change", (e) => takeGpx(e.target.files[0]));
  $("gpx-change").addEventListener("click", resetGpx);
  $("relation-extract").addEventListener("click", extractRelation);
  $("relation-id").addEventListener("keydown", (e) => { if (e.key === "Enter") extractRelation(); });
  for (const radio of document.querySelectorAll("[name=profile]")) radio.addEventListener("change", () => {
    hideResult();
    refreshConvert();
  });
  // a file dropped next to the zone must not replace the page
  for (const type of ["dragover", "drop"]) addEventListener(type, (e) => e.preventDefault());

  $("network").addEventListener("change", () => {
    hideResult();
    state.line = null;
    $("line-filter").value = "";
    showLines();
    checkMapped();
  });
  $("line-filter").addEventListener("input", showLines);
  // one line at a time: turning one on turns the other off
  $("lines").addEventListener("change", (e) => {
    state.line = e.target.checked ? e.target.value : null;
    for (const box of $("lines").querySelectorAll("input")) box.checked = box.value === state.line;
    refreshConvert();
  });
  for (const radio of document.querySelectorAll("[name=format]")) {
    radio.addEventListener("change", () => {
      hideResult();
      for (const p of document.querySelectorAll("[data-panel]")) p.hidden = !p.dataset.panel.split(" ").includes(format());
      refreshConvert();
    });
  }

  for (const id of ["operator-value", "operator-new"]) $(id).addEventListener("input", refreshConvert);
  for (const id of ["operator-action", "operator-routes", "operator-platforms", "operator-stops"]) $(id).addEventListener("change", refreshConvert);

  $("fix-open").addEventListener("click", openFix);
  $("fix-dialog").addEventListener("close", closeFix);
  $("shape-open").addEventListener("click", openShapes);
  $("shape-dialog").addEventListener("close", closeShapes);
  $("shape-show-all").addEventListener("change", showShapeRows);
  $("shape-all").addEventListener("click", () => { for (const r of state.shapes.plan.rows) if (r.status === "changed") state.shapes.chosen.add(r.key); showShapeRows(); });
  $("shape-none").addEventListener("click", () => { state.shapes.chosen.clear(); showShapeRows(); });
  $("show-refs").addEventListener("click", openReview);
  $("ref-dialog").addEventListener("close", closeReview);
  $("ref-show-all").addEventListener("change", showRefRows);
  $("ref-search").addEventListener("input", showRefRows);
  $("ref-remove-all").addEventListener("click", () => {
    for (const row of listRefs(state.review).filter((r) => r.reason)) removeRef(state.review, row);
    state.reviewChanged = true;
    showShared();
    showRefRows();
  });
  $("split-roundabouts").addEventListener("change", (e) => setOption("split_roundabouts", e.target.checked));
  $("stop-refs-from-gtfs").addEventListener("change", (e) => setOption("stop_refs_from_gtfs", e.target.checked));
  $("verbose").addEventListener("change", (e) => $("journal").classList.toggle("verbose", e.target.checked));
  $("only-warnings").addEventListener("change", (e) => $("journal").classList.toggle("only-warnings", e.target.checked));
  $("journal-clear").addEventListener("click", () => {
    $("journal").replaceChildren();
    state.warnings = 0;
    showWarningCount();
  });
  $("journal-copy").addEventListener("click", () => navigator.clipboard.writeText([...$("journal").children].map((li) => li.textContent).join("\n")));
  $("cache-clear").addEventListener("click", async () => {
    await clearCaches();
    settingsPage.status("good", "Downloaded feeds and kept answers cleared.");
  });
}

const settingsPage = initSettings((key) => {
  showSettingsCount();
  showOptions();
  settingsPage?.status("", "");
  if (!state.controller && (key === undefined || key === "modes" || key === "networks")) showNetworks();
});
try {
  $("gtfs-id").value = localStorage.getItem(FEED_STORE) || "";
} catch { /* storage unavailable */ }
wire();
showSettingsCount();
showOptions();
selectView(viewFromAddress(), { push: false });
