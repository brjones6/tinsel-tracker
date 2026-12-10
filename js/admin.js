import { GAME } from "./config.js";
import { createStore, isDemo, revealTime, REVEAL_DELAY_HOURS } from "./store.js";
import { compressImage, fillPhotos, wirePhotoClicks } from "./photos.js";
import { thievesOf, hasTags, fmtNames, nameIndex, normKey, splitNames, dedupe, cleanName } from "./names.js";
import { createTagInput } from "./tags.js";

const whoStole = (m) => fmtNames(thievesOf(m));
const suggestNames = () => nameIndex(state.moves);

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toLocalInput = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), 3000);
}
const errMsg = (e) => String(e?.code || "").includes("permission")
  ? "Permission denied — are the latest firestore.rules published?"
  : e?.message || String(e);

let store;
let state = { households: [], moves: [] };
let pending = null; // newer data held back while you have unsaved edits
let yardMap, yardLayer, newPin;
let memberNames = new Map(); // uid -> joined name (for moves logged before names were saved)

boot();

async function boot() {
  try {
    store = await createStore();
  } catch (e) {
    return gate(`<h2>Couldn't connect</h2><p>Check <code>js/config.js</code>.</p><p class="muted">${esc(e.message)}</p>`);
  }
  if (isDemo) $("#demoBanner").hidden = false;
  if (store.mode === "firebase" && !store.member) {
    return gate(`<h2>Join first</h2><p>Open the <a href="./">tracker</a>, join with the neighborhood code, then come back here.</p>`);
  }
  if (!store.isAdmin) {
    return gate(`<h2>Admins only</h2>
      <p>This page is for game admins. To make yourself an admin, go to Firebase console → Firestore → Data,
      create a collection named <code>admins</code>, and add a document whose ID is your Player ID:</p>
      <p><code class="big-code">${esc(store.uid)}</code></p><p>Then reload this page.</p>`);
  }
  start();
}

function gate(html) {
  $("#gate").hidden = false;
  $("#gateMsg").innerHTML = html;
}

function start() {
  $("#admin").hidden = false;
  store.migrateLegacy()
    .then((n) => n && toast(`Updated ${n} older move${n === 1 ? "" : "s"} for the new rules`))
    .catch((e) => toast("Couldn't upgrade older moves: " + errMsg(e)));
  $("#whoami").innerHTML = store.mode === "firebase"
    ? `Signed in as <b>${esc(store.member?.name)}</b> (admin) · Player ID <code>${esc(store.uid)}</code>` : "";
  initTabs();
  initAddMove();
  initYards();
  $("#moveFilter").oninput = renderMoves;
  wirePhotoClicks($("#moveRows"), store, (id) => {
    const m = state.moves.find((x) => x.id === id);
    return m ? `${m.householdName} · ${whoStole(m)} · ${m.at.toLocaleString()}` : "";
  });
  $("#btnReload").onclick = () => { applyData(pending); };
  $("#btnPlayers").onclick = loadPlayers;
  $("#btnCsv").onclick = downloadCsv;
  $("#btnJson").onclick = downloadJson;
  $("#thiefFilter").oninput = renderThieves;
  $("#btnMigrate").onclick = migrateLegacy;

  store.listMembers().then((list) => {
    memberNames = new Map(list.map((p) => [p.id, p.name]));
    if (!$$(".dirty").length) renderMoves();
  }).catch(() => {});

  store.subscribe((data, err) => {
    if (err) { toast("Connection problem: " + errMsg(err)); return; }
    if ($$(".dirty").length) { pending = data; $("#staleNote").hidden = false; return; }
    applyData(data);
  });
}

function applyData(data) {
  if (!data) return;
  state = data;
  pending = null;
  $("#staleNote").hidden = true;
  renderAll();
}

function renderAll() {
  renderYardOptions();
  renderMoves();
  renderYards();
  renderThieves();
}

const sortedMoves = () => [...state.moves].sort((a, b) => a.at - b.at);
const liveMoves = () => sortedMoves().filter((m) => !m.cancelled);
const END = new Date(GAME.endsAt);

// What players currently see for a move.
function statusOf(m) {
  if (m.cancelled) return { cls: "st-del", text: `🗑 Deleted by ${m.cancelledByName || "?"}${m.cancelledAt ? " · " + fmtStamp(m.cancelledAt) : ""}` };
  if (Date.now() >= END.getTime()) return { cls: "st-pub", text: "Public (game over)" };
  if (m.legacy) return { cls: "", text: "Older entry (upgrading…)" };
  const t = revealTime(m, new Map(state.moves.map((x) => [x.id, x])));
  if (!t) return { cls: "st-hid", text: `🤫 Hidden until the next steal + ${REVEAL_DELAY_HOURS}h` };
  if (t > new Date()) return { cls: "st-hid", text: `🤫 Hidden until ${fmtStamp(t)}` };
  return { cls: "st-pub", text: "Public" };
}
const sortedYards = () => [...state.households].sort((a, b) => a.name.localeCompare(b.name));
const yardOptions = (sel) => sortedYards()
  .map((h) => `<option value="${esc(h.id)}"${h.id === sel ? " selected" : ""}>${esc(h.name)}</option>`).join("");

// ------------------------------------------------------------ tabs
function initTabs() {
  $$(".tabs [data-tab]").forEach((b) => {
    b.onclick = () => {
      $$(".tabs [data-tab]").forEach((x) => x.setAttribute("aria-selected", x === b));
      $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== b.dataset.tab));
      if (b.dataset.tab === "yards") setTimeout(() => { yardMap.invalidateSize(); fitYards(); }, 50);
      if (b.dataset.tab === "players") loadPlayers();
    };
  });
}

// ------------------------------------------------------------ add a move
let addPhotoData = null;
let addTags;
function clearAddPhoto() {
  addPhotoData = null;
  $("#addPreview").hidden = true;
  $("#addPick").hidden = false;
}

function initAddMove() {
  const f = $("#addMove");
  addTags = createTagInput($("#addThieves"), { suggest: suggestNames, placeholder: "Type or pick names…", label: "Stolen by" });
  f.at.value = toLocalInput(new Date());
  f.photo.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      addPhotoData = await compressImage(file);
      $("#addPreview img").src = addPhotoData;
      $("#addPreview").hidden = false;
      $("#addPick").hidden = true;
    } catch (err) { toast(err.message); clearAddPhoto(); }
    finally { e.target.value = ""; }
  };
  $("#addPhotoRemove").onclick = clearAddPhoto;
  f.onsubmit = async (e) => {
    e.preventDefault();
    const h = state.households.find((x) => x.id === f.householdId.value);
    const at = new Date(f.at.value);
    if (!h) return toast("Pick a yard (add new ones on the Yards tab).");
    if (isNaN(at)) return toast("Pick a valid date and time.");
    addTags.commit();
    const thieves = addTags.get();
    if (!thieves.length) return toast("Add at least one name in “Stolen by”.");
    const btn = $("button[type=submit]", f);
    btn.disabled = true;
    try {
      await store.addMove({
        type: f.type.value, householdId: h.id, householdName: h.name, lat: h.lat, lng: h.lng,
        thieves, note: f.note.value.trim(), at, photoData: addPhotoData,
      });
      addTags.set([]); f.note.value = "";
      clearAddPhoto();
      toast(`Added: ${h.name}`);
    } catch (err) { toast("Couldn't add: " + errMsg(err)); }
    finally { btn.disabled = false; }
  };
}

function renderYardOptions() {
  const sel = $("#addMove").householdId;
  const cur = sel.value;
  sel.innerHTML = `<option value="" disabled ${cur ? "" : "selected"}>Choose a yard…</option>` + yardOptions(cur);
}

// ------------------------------------------------------------ moves list
function renderMoves() {
  const q = $("#moveFilter").value.trim().toLowerCase();
  let k = 0;
  const all = sortedMoves().map((m) => ({ ...m, n: m.cancelled ? "–" : ++k }));
  const list = all.reverse().filter((m) => !q ||
    [m.householdName, whoStole(m), m.note].some((v) => String(v || "").toLowerCase().includes(q)));
  $("#moveCount").textContent = `(${state.moves.length})`;
  const box = $("#moveRows");
  if (!list.length) { box.innerHTML = `<p class="muted empty-row">${q ? "No matches." : "No moves yet — add one above."}</p>`; return; }
  box.innerHTML = list.map((m) => `
    <form class="row-item${m.cancelled ? " is-deleted" : ""}" data-id="${esc(m.id)}">
      <span class="n">#${m.n}<small class="status ${statusOf(m).cls}">${esc(statusOf(m).text)}</small></span>
      <label><span class="m-lbl">Type</span><select name="type">
        <option value="steal"${m.type === "steal" ? " selected" : ""}>Stolen</option>
        <option value="start"${m.type === "start" ? " selected" : ""}>Start</option></select></label>
      <label><span class="m-lbl">Yard</span><select name="householdId">${yardOptions(m.householdId)}
        ${state.households.some((h) => h.id === m.householdId) ? "" : `<option value="${esc(m.householdId)}" selected>${esc(m.householdName)} (deleted)</option>`}</select></label>
      <div class="thief-cell"><span class="m-lbl">Stolen by</span><div class="row-tags"></div>
        ${hasTags(m) ? "" : `<small class="legacy" title="Logged with the old one-line box as “${esc(m.thief)}”. Saving this row (or converting on the Thieves tab) stores it as tags.">from old text</small>`}</div>
      <label><span class="m-lbl">When</span><input name="at" type="datetime-local" required value="${toLocalInput(m.at)}" /></label>
      <label><span class="m-lbl">Note</span><input name="note" maxlength="500" value="${esc(m.note)}" /></label>
      <span class="ph-cell">${photoCell(m.id, m.photo)}</span>
      <span class="reported" title="Player ID: ${esc(m.createdBy || "?")}"><span class="m-lbl">Reported</span>
        <b>${esc(reporterName(m))}</b><small>${m.createdAt ? fmtStamp(m.createdAt) : "—"}</small></span>
      <span class="btns">
        <button type="submit" class="save" disabled>Save</button>
        ${m.cancelled ? `<button type="button" class="restore" title="Undo the player's delete">↩︎</button>` : ""}
        <button type="button" class="del" title="Delete permanently">🗑</button>
      </span>
    </form>`).join("");

  fillPhotos(box, store);
  $$(".row-item", box).forEach((row) => {
    const m = state.moves.find((x) => x.id === row.dataset.id);
    row.oninput = row.onchange = (e) => { if (e.target.type !== "file") markDirty(row); };
    wirePhotoCell($(".ph-cell", row), m);
    const tags = createTagInput($(".row-tags", row), { suggest: suggestNames, placeholder: "Add name…", label: "Stolen by" });
    tags.set(thievesOf(m));
    row.onsubmit = async (e) => {
      e.preventDefault();
      const h = state.households.find((x) => x.id === row.householdId.value);
      const at = new Date(row.at.value);
      if (isNaN(at)) return toast("Invalid date.");
      tags.commit();
      const thieves = tags.get();
      if (!thieves.length) return toast("Add at least one name in “Stolen by”.");
      const patch = { type: row.type.value, thieves, note: row.note.value.trim(), at };
      if (h && h.id !== m.householdId) Object.assign(patch, { householdId: h.id, householdName: h.name, lat: h.lat, lng: h.lng });
      await saveRow(row, () => store.updateMove(m.id, patch), "Move updated");
    };
    $(".del", row).onclick = (e) => confirmDelete(e.currentTarget, async () => {
      await store.deleteMove(m.id);
      toast("Move deleted");
    });
    const restore = $(".restore", row);
    if (restore) restore.onclick = async () => {
      restore.disabled = true;
      try { await store.updateMove(m.id, { cancelled: false }); toast("Steal restored"); }
      catch (err) { toast("Couldn't restore: " + errMsg(err)); restore.disabled = false; }
    };
  });
}

const reporterName = (m) => m.createdByName || memberNames.get(m.createdBy) || (m.createdBy ? "Unknown player" : "—");
const fmtStamp = (d) => d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// ---- per-row photo: add / replace / remove (saved immediately)
function photoCell(id, has) {
  return `${has ? `<button type="button" class="ph ph-loading row-ph" data-open-photo="${esc(id)}" title="View photo"><img data-photo="${esc(id)}" alt="" /></button>` : ""}
    <label class="mini" title="${has ? "Replace photo" : "Add photo"}">${has ? "🔄" : "📷 Add"}<input type="file" accept="image/*" /></label>
    ${has ? `<button type="button" class="mini ph-del" title="Remove photo">✕</button>` : ""}`;
}

function wirePhotoCell(cell, m) {
  const redraw = (has) => {
    m.photo = has;
    cell.innerHTML = photoCell(m.id, has);
    fillPhotos(cell, store);
    wirePhotoCell(cell, m);
  };
  $("input[type=file]", cell).onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    cell.classList.add("busy");
    try {
      const data = await compressImage(file);
      await store.setPhoto(m.id, data);
      if (!m.photo) await store.setPhotoFlag(m.id, true);
      redraw(true);
      toast("Photo saved");
    } catch (err) { toast("Couldn't save photo: " + errMsg(err)); }
    finally { cell.classList.remove("busy"); e.target.value = ""; }
  };
  const del = $(".ph-del", cell);
  if (del) del.onclick = (e) => confirmDelete(e.currentTarget, async () => {
    await store.deletePhoto(m.id);
    await store.setPhotoFlag(m.id, false);
    redraw(false);
    toast("Photo removed");
  });
}

function markDirty(row) {
  row.classList.add("dirty");
  $(".save", row).disabled = false;
}

async function saveRow(row, fn, msg) {
  const btn = $(".save", row);
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    await fn();
    row.classList.remove("dirty");
    toast(msg);
    if (pending && !$$(".dirty").length) applyData(pending);
  } catch (err) {
    toast("Couldn't save: " + errMsg(err));
    btn.disabled = false;
  } finally { btn.textContent = "Save"; }
}

// Two-tap delete (no browser pop-ups)
function confirmDelete(btn, fn) {
  if (btn.dataset.armed) {
    btn.disabled = true;
    fn().catch((err) => { toast("Couldn't delete: " + errMsg(err)); btn.disabled = false; });
    return;
  }
  const old = btn.textContent;
  btn.dataset.armed = "1"; btn.textContent = "Sure?"; btn.classList.add("armed");
  setTimeout(() => {
    if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = old; btn.classList.remove("armed"); }
  }, 3000);
}

// ------------------------------------------------------------ yards
function initYards() {
  yardMap = L.map("yardMap").setView(GAME.mapCenter || [39.8283, -98.5795], GAME.mapCenter ? GAME.mapZoom : 4);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(yardMap);
  yardLayer = L.layerGroup().addTo(yardMap);

  const f = $("#addYard");
  yardMap.on("click", (e) => setNewPin(e.latlng.lat, e.latlng.lng));
  [f.lat, f.lng].forEach((i) => (i.oninput = () => {
    const lat = parseFloat(f.lat.value), lng = parseFloat(f.lng.value);
    if (!isNaN(lat) && !isNaN(lng)) setNewPin(lat, lng, false);
  }));
  $("#btnFind").onclick = async () => {
    const q = f.address.value.trim();
    if (!q) return toast("Type an address first.");
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
      const [hit] = await r.json();
      if (!hit) return toast("Address not found — click the map instead.");
      setNewPin(+hit.lat, +hit.lon);
      yardMap.setView([+hit.lat, +hit.lon], 18);
    } catch { toast("Address lookup failed — click the map instead."); }
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const lat = parseFloat(f.lat.value), lng = parseFloat(f.lng.value);
    if (isNaN(lat) || isNaN(lng)) return toast("Set the location (find the address or click the map).");
    try {
      await store.addHousehold({ name: f.elements.name.value.trim(), address: f.address.value.trim(), lat, lng });
      toast(`Added yard: ${f.elements.name.value.trim()}`);
      f.reset();
      if (newPin) { newPin.remove(); newPin = null; }
    } catch (err) { toast("Couldn't add yard: " + errMsg(err)); }
  };
}

function setNewPin(lat, lng, fill = true) {
  const f = $("#addYard");
  if (fill) { f.lat.value = lat.toFixed(6); f.lng.value = lng.toFixed(6); }
  if (!newPin) {
    newPin = L.marker([lat, lng], { draggable: true, title: "New yard" }).addTo(yardMap);
    newPin.on("dragend", () => { const p = newPin.getLatLng(); setNewPin(p.lat, p.lng); });
  } else newPin.setLatLng([lat, lng]);
}

let fittedYards = false;
function fitYards() {
  if (fittedYards || !state.households.length || $('[data-panel="yards"]').hidden) return;
  fittedYards = true;
  const b = L.latLngBounds(state.households.map((h) => [h.lat, h.lng]));
  state.households.length === 1 ? yardMap.setView(b.getCenter(), 17) : yardMap.fitBounds(b.pad(0.3), { maxZoom: 18 });
}

function renderYards() {
  const visits = new Map();
  state.moves.forEach((m) => visits.set(m.householdId, (visits.get(m.householdId) || 0) + 1));
  const yards = sortedYards();
  $("#yardCount").textContent = `(${yards.length})`;

  // map pins
  yardLayer.clearLayers();
  const pins = new Map();
  yards.forEach((h) => {
    const mk = L.marker([h.lat, h.lng], {
      draggable: true, title: h.name,
      icon: L.divIcon({ className: "", html: `<div class="yard-pin">${esc(h.name)}</div>`, iconSize: null, iconAnchor: [0, 12] }),
    }).addTo(yardLayer);
    mk.on("dragend", () => {
      const row = $(`#yardRows [data-id="${CSS.escape(h.id)}"]`);
      const p = mk.getLatLng();
      row.lat.value = p.lat.toFixed(6); row.lng.value = p.lng.toFixed(6);
      markDirty(row);
      row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    pins.set(h.id, mk);
  });
  fitYards();

  const box = $("#yardRows");
  if (!yards.length) { box.innerHTML = `<p class="muted empty-row">No yards yet — add one above.</p>`; return; }
  box.innerHTML = yards.map((h) => {
    const n = visits.get(h.id) || 0;
    return `<form class="row-item" data-id="${esc(h.id)}">
      <label><span class="m-lbl">Name</span><input name="name" maxlength="60" required value="${esc(h.name)}" /></label>
      <label><span class="m-lbl">Address</span><input name="address" maxlength="200" value="${esc(h.address)}" /></label>
      <label><span class="m-lbl">Latitude</span><input name="lat" type="number" step="any" required value="${+h.lat.toFixed(6)}" /></label>
      <label><span class="m-lbl">Longitude</span><input name="lng" type="number" step="any" required value="${+h.lng.toFixed(6)}" /></label>
      <span class="visits">${n}<span class="m-lbl"> visit${n === 1 ? "" : "s"}</span></span>
      <span class="btns">
        <button type="submit" class="save" disabled>Save</button>
        <button type="button" class="del" ${n ? `disabled title="Used by ${n} move(s) — delete or reassign those first"` : 'title="Delete"'}>🗑</button>
      </span>
    </form>`;
  }).join("");

  $$(".row-item", box).forEach((row) => {
    const id = row.dataset.id;
    row.oninput = row.onchange = () => {
      markDirty(row);
      const lat = parseFloat(row.lat.value), lng = parseFloat(row.lng.value);
      if (!isNaN(lat) && !isNaN(lng)) pins.get(id)?.setLatLng([lat, lng]);
    };
    row.onsubmit = async (e) => {
      e.preventDefault();
      const patch = {
        name: row.elements.name.value.trim(), address: row.address.value.trim(),
        lat: parseFloat(row.lat.value), lng: parseFloat(row.lng.value),
      };
      if (isNaN(patch.lat) || isNaN(patch.lng)) return toast("Latitude/longitude must be numbers.");
      await saveRow(row, () => store.updateHousehold(id, patch), "Yard updated (and its moves)");
    };
    $(".del", row).onclick = (e) => confirmDelete(e.currentTarget, async () => {
      await store.deleteHousehold(id);
      toast("Yard deleted");
    });
  });
}

// ------------------------------------------------------------ thieves
function thiefStats() {
  const map = new Map();
  const moves = liveMoves();
  moves.forEach((m) => {
    const crew = thievesOf(m);
    crew.forEach((name) => {
      const k = normKey(name);
      const t = map.get(k) || { key: k, name, steals: 0, solo: 0, crew: 0, placed: 0, partners: new Map(), last: null, moves: 0 };
      t.name = name; // latest spelling wins
      t.moves++;
      if (m.type === "steal") {
        t.steals++;
        crew.length === 1 ? t.solo++ : t.crew++;
        crew.forEach((o) => { if (normKey(o) !== k) t.partners.set(o, (t.partners.get(o) || 0) + 1); });
        t.last = m;
      } else t.placed++;
      map.set(k, t);
    });
  });
  return [...map.values()].sort((a, b) => b.steals - a.steals || a.name.localeCompare(b.name));
}

function renderThieves() {
  // older free-text entries waiting to be converted
  const legacy = sortedMoves().map((m, i) => ({ ...m, n: i + 1 })).filter((m) => !hasTags(m) && m.thief);
  $("#migrateCard").hidden = !legacy.length;
  if (legacy.length) {
    $("#migrateList").innerHTML = legacy.map((m) => `<li><span class="n">#${m.n}</span> <span class="old">“${esc(m.thief)}”</span> →
      ${splitNames(m.thief).map((n) => `<span class="tag static">${esc(n)}</span>`).join(" ")}</li>`).join("");
    $("#btnMigrate").textContent = `Convert ${legacy.length} move${legacy.length === 1 ? "" : "s"}`;
  }

  const q = normKey($("#thiefFilter").value);
  const stats = thiefStats();
  $("#thiefCount").textContent = `(${stats.length})`;
  const list = stats.filter((t) => !q || t.key.includes(q));
  const box = $("#thiefRows");
  if (!list.length) { box.innerHTML = `<p class="muted empty-row">${q ? "No matches." : "No names logged yet."}</p>`; return; }
  box.innerHTML = list.map((t) => {
    const partners = [...t.partners.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([n, c]) => `${esc(n)}${c > 1 ? ` <small>×${c}</small>` : ""}`).join(", ");
    return `<div class="row-item thief-row" data-key="${esc(t.key)}">
      <span class="t-name"><b>${esc(t.name)}</b>${t.placed ? ` <small class="muted">(placed ${COW_START_LABEL(t.placed)})</small>` : ""}</span>
      <span class="stat big"><span class="m-lbl">Steals</span>${t.steals}</span>
      <span class="stat"><span class="m-lbl">Solo</span>${t.solo}</span>
      <span class="stat"><span class="m-lbl">With crew</span>${t.crew}</span>
      <span class="partners"><span class="m-lbl">Usually with</span>${partners || '<span class="muted">—</span>'}</span>
      <span class="last"><span class="m-lbl">Most recent</span>${t.last ? `${esc(t.last.householdName)}<small>${fmtStamp(t.last.at)}</small>` : '<span class="muted">—</span>'}</span>
      <span class="btns"><button type="button" class="rename">✏️ Rename</button></span>
    </div>`;
  }).join("");

  $$(".thief-row", box).forEach((row) => {
    const t = list.find((x) => x.key === row.dataset.key);
    $(".rename", row).onclick = () => startRename(row, t);
  });
}
const COW_START_LABEL = (n) => (n === 1 ? "the starting yard" : `${n} starts`);

function startRename(row, t) {
  row.classList.add("dirty", "renaming"); // "dirty" holds back live refreshes while typing
  const cell = $(".t-name", row);
  cell.innerHTML = `<input class="rename-input" maxlength="60" value="${esc(t.name)}" aria-label="New name" />
    <small class="rename-hint muted"></small>`;
  $(".btns", row).innerHTML = `<button type="button" class="save" disabled>Save</button><button type="button" class="cancel">Cancel</button>`;
  const input = $(".rename-input", cell), hint = $(".rename-hint", cell), save = $(".save", row);
  const others = thiefStats().filter((x) => x.key !== t.key);
  const update = () => {
    const nn = cleanName(input.value), k = normKey(nn);
    const target = others.find((x) => x.key === k);
    save.disabled = !nn || nn === t.name;
    save.textContent = target ? "Merge" : "Save";
    hint.textContent = target ? `Will merge into “${target.name}” (${target.steals} steal${target.steals === 1 ? "" : "s"}).` : "";
  };
  input.oninput = update;
  input.onkeydown = (e) => { if (e.key === "Enter" && !save.disabled) save.click(); if (e.key === "Escape") cancel(); };
  const cancel = () => { row.classList.remove("dirty", "renaming"); if (pending) applyData(pending); else renderThieves(); };
  $(".cancel", row).onclick = cancel;
  save.onclick = async () => {
    const nn = cleanName(input.value);
    const target = others.find((x) => x.key === normKey(nn));
    const finalName = target ? target.name : nn;
    const updates = state.moves
      .filter((m) => thievesOf(m).some((n) => normKey(n) === t.key))
      .map((m) => ({ id: m.id, patch: { thieves: dedupe(thievesOf(m).map((n) => (normKey(n) === t.key ? finalName : n))) } }));
    save.disabled = true; save.textContent = "Saving…";
    try {
      await store.bulkUpdateMoves(updates);
      row.classList.remove("dirty", "renaming");
      toast(target ? `Merged “${t.name}” into “${finalName}” (${updates.length} moves)` : `Renamed to “${finalName}” in ${updates.length} move${updates.length === 1 ? "" : "s"}`);
      if (pending) applyData(pending); else renderThieves();
    } catch (err) {
      toast("Couldn't rename: " + errMsg(err));
      update();
    }
  };
  input.focus(); input.select();
}

async function migrateLegacy() {
  const legacy = state.moves.filter((m) => !hasTags(m) && m.thief);
  const btn = $("#btnMigrate");
  btn.disabled = true; btn.textContent = "Converting…";
  try {
    await store.bulkUpdateMoves(legacy.map((m) => ({ id: m.id, patch: { thieves: splitNames(m.thief) } })));
    toast(`Converted ${legacy.length} move${legacy.length === 1 ? "" : "s"} to name tags`);
  } catch (err) { toast("Couldn't convert: " + errMsg(err)); }
  finally { btn.disabled = false; renderThieves(); }
}

// ------------------------------------------------------------ players
async function loadPlayers() {
  const box = $("#playerRows");
  box.innerHTML = `<p class="muted">Loading…</p>`;
  let list;
  try { list = await store.listMembers(); }
  catch (err) { box.innerHTML = `<p class="err">${esc(errMsg(err))}</p>`; return; }
  list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (!list.length) { box.innerHTML = `<p class="muted">Nobody has joined yet.</p>`; return; }
  box.innerHTML = list.map((p) => {
    const me = p.id === store.uid;
    return `<div class="player" data-id="${esc(p.id)}">
      <div class="who"><b>${esc(p.name)}</b>${p.isAdmin ? ' <span class="pill">admin</span>' : ""}${me ? ' <span class="pill you">you</span>' : ""}
        <div class="muted small">Joined ${p.joinedAt ? p.joinedAt.toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "?"} · <code>${esc(p.id)}</code></div></div>
      ${me ? "" : `<span class="btns">
        <button type="button" class="adm">${p.isAdmin ? "Remove admin" : "Make admin"}</button>
        <button type="button" class="del">Remove</button></span>`}
    </div>`;
  }).join("");
  $$(".player", box).forEach((el) => {
    const p = list.find((x) => x.id === el.dataset.id);
    const adm = $(".adm", el), del = $(".del", el);
    if (adm) adm.onclick = async () => {
      adm.disabled = true;
      try { await store.setAdmin(p.id, !p.isAdmin, p.name); toast(p.isAdmin ? "Admin removed" : `${p.name} is now an admin`); loadPlayers(); }
      catch (err) { toast(errMsg(err)); adm.disabled = false; }
    };
    if (del) del.onclick = (e) => confirmDelete(e.currentTarget, async () => {
      if (p.isAdmin) await store.setAdmin(p.id, false);
      await store.deleteMember(p.id);
      toast(`${p.name} removed`);
      loadPlayers();
    });
  });
}

// ------------------------------------------------------------ backup
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const stamp = () => new Date().toISOString().slice(0, 10);

function downloadCsv() {
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["#", "Type", "Yard", "Address", "Stolen by", "When", "Note", "Latitude", "Longitude", "Reported by", "Reported at", "Reporter Player ID", "Crew size", "Status"]];
  let k = 0;
  sortedMoves().forEach((m) => {
    const h = state.households.find((x) => x.id === m.householdId);
    rows.push([m.cancelled ? "" : ++k, m.type, m.householdName, h?.address || "", whoStole(m), m.at.toLocaleString(), m.note, m.lat, m.lng,
      reporterName(m), m.createdAt ? m.createdAt.toLocaleString() : "", m.createdBy || "", thievesOf(m).length, statusOf(m).text]);
  });
  download(`tinsel-moves-${stamp()}.csv`, "﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n"), "text/csv");
}

function downloadJson() {
  const out = {
    exportedAt: new Date().toISOString(),
    households: state.households.map(({ createdAt, ...h }) => h),
    moves: sortedMoves().map((m) => ({ ...m, at: m.at.toISOString(), createdAt: m.createdAt ? m.createdAt.toISOString() : null, cancelledAt: m.cancelledAt ? m.cancelledAt.toISOString() : undefined, createdByName: reporterName(m), thieves: thievesOf(m) })),
  };
  download(`tinsel-backup-${stamp()}.json`, JSON.stringify(out, null, 2), "application/json");
}
