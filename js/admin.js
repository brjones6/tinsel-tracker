import { GAME } from "./config.js";
import { createStore, isDemo } from "./store.js";
import { compressImage, fillPhotos, wirePhotoClicks } from "./photos.js";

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
  $("#whoami").innerHTML = store.mode === "firebase"
    ? `Signed in as <b>${esc(store.member?.name)}</b> (admin) · Player ID <code>${esc(store.uid)}</code>` : "";
  initTabs();
  initAddMove();
  initYards();
  $("#moveFilter").oninput = renderMoves;
  wirePhotoClicks($("#moveRows"), store, (id) => {
    const m = state.moves.find((x) => x.id === id);
    return m ? `${m.householdName} · ${m.thief} · ${m.at.toLocaleString()}` : "";
  });
  $("#btnReload").onclick = () => { applyData(pending); };
  $("#btnPlayers").onclick = loadPlayers;
  $("#btnCsv").onclick = downloadCsv;
  $("#btnJson").onclick = downloadJson;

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
}

const sortedMoves = () => [...state.moves].sort((a, b) => a.at - b.at);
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
function clearAddPhoto() {
  addPhotoData = null;
  $("#addPreview").hidden = true;
  $("#addPick").hidden = false;
}

function initAddMove() {
  const f = $("#addMove");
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
    const btn = $("button[type=submit]", f);
    btn.disabled = true;
    try {
      await store.addMove({
        type: f.type.value, householdId: h.id, householdName: h.name, lat: h.lat, lng: h.lng,
        thief: f.thief.value.trim(), note: f.note.value.trim(), at, photoData: addPhotoData,
      });
      f.thief.value = ""; f.note.value = "";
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
  const all = sortedMoves().map((m, i) => ({ ...m, n: i + 1 }));
  const list = all.reverse().filter((m) => !q ||
    [m.householdName, m.thief, m.note].some((v) => String(v || "").toLowerCase().includes(q)));
  $("#moveCount").textContent = `(${state.moves.length})`;
  const box = $("#moveRows");
  if (!list.length) { box.innerHTML = `<p class="muted empty-row">${q ? "No matches." : "No moves yet — add one above."}</p>`; return; }
  box.innerHTML = list.map((m) => `
    <form class="row-item" data-id="${esc(m.id)}">
      <span class="n">#${m.n}</span>
      <label><span class="m-lbl">Type</span><select name="type">
        <option value="steal"${m.type === "steal" ? " selected" : ""}>Stolen</option>
        <option value="start"${m.type === "start" ? " selected" : ""}>Start</option></select></label>
      <label><span class="m-lbl">Yard</span><select name="householdId">${yardOptions(m.householdId)}
        ${state.households.some((h) => h.id === m.householdId) ? "" : `<option value="${esc(m.householdId)}" selected>${esc(m.householdName)} (deleted)</option>`}</select></label>
      <label><span class="m-lbl">Stolen by</span><input name="thief" maxlength="60" required value="${esc(m.thief)}" /></label>
      <label><span class="m-lbl">When</span><input name="at" type="datetime-local" required value="${toLocalInput(m.at)}" /></label>
      <label><span class="m-lbl">Note</span><input name="note" maxlength="500" value="${esc(m.note)}" /></label>
      <span class="ph-cell">${photoCell(m.id, m.photo)}</span>
      <span class="reported" title="Player ID: ${esc(m.createdBy || "?")}"><span class="m-lbl">Reported</span>
        <b>${esc(reporterName(m))}</b><small>${m.createdAt ? fmtStamp(m.createdAt) : "—"}</small></span>
      <span class="btns">
        <button type="submit" class="save" disabled>Save</button>
        <button type="button" class="del" title="Delete">🗑</button>
      </span>
    </form>`).join("");

  fillPhotos(box, store);
  $$(".row-item", box).forEach((row) => {
    const m = state.moves.find((x) => x.id === row.dataset.id);
    row.oninput = row.onchange = (e) => { if (e.target.type !== "file") markDirty(row); };
    wirePhotoCell($(".ph-cell", row), m);
    row.onsubmit = async (e) => {
      e.preventDefault();
      const h = state.households.find((x) => x.id === row.householdId.value);
      const at = new Date(row.at.value);
      if (isNaN(at)) return toast("Invalid date.");
      const patch = { type: row.type.value, thief: row.thief.value.trim(), note: row.note.value.trim(), at };
      if (h && h.id !== m.householdId) Object.assign(patch, { householdId: h.id, householdName: h.name, lat: h.lat, lng: h.lng });
      await saveRow(row, () => store.updateMove(m.id, patch), "Move updated");
    };
    $(".del", row).onclick = (e) => confirmDelete(e.currentTarget, async () => {
      await store.deleteMove(m.id);
      toast("Move deleted");
    });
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
  const rows = [["#", "Type", "Yard", "Address", "Stolen by", "When", "Note", "Latitude", "Longitude", "Reported by", "Reported at", "Reporter Player ID"]];
  sortedMoves().forEach((m, i) => {
    const h = state.households.find((x) => x.id === m.householdId);
    rows.push([i + 1, m.type, m.householdName, h?.address || "", m.thief, m.at.toLocaleString(), m.note, m.lat, m.lng,
      reporterName(m), m.createdAt ? m.createdAt.toLocaleString() : "", m.createdBy || ""]);
  });
  download(`tinsel-moves-${stamp()}.csv`, "﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n"), "text/csv");
}

function downloadJson() {
  const out = {
    exportedAt: new Date().toISOString(),
    households: state.households.map(({ createdAt, ...h }) => h),
    moves: sortedMoves().map((m) => ({ ...m, at: m.at.toISOString(), createdAt: m.createdAt ? m.createdAt.toISOString() : null, createdByName: reporterName(m) })),
  };
  download(`tinsel-backup-${stamp()}.json`, JSON.stringify(out, null, 2), "application/json");
}
