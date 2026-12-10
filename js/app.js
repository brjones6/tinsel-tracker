import { GAME } from "./config.js";
import { createStore, isDemo, revealTime, deleteDeadline, stealBack, isStealBack, REVEAL_DELAY_HOURS } from "./store.js";
import { compressImage, fillPhotos, wirePhotoClicks } from "./photos.js";
import { thievesOf, fmtNames, nameIndex, normKey } from "./names.js";
import { createTagInput } from "./tags.js";

const whoStole = (m) => fmtNames(thievesOf(m));

// ------------------------------------------------------------ helpers
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const END = new Date(GAME.endsAt);
const COW = GAME.cowName || "Tinsel";
const PALETTE = ["#a61e2a", "#1f6b45", "#c98a1b", "#2f5d9b", "#7a3f8f", "#b5562b", "#2b8a8a", "#8a6d1f", "#5b6b2f", "#9b2f5d"];

const fmtWhen = (d) => d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function fmtDur(ms) {
  const m = Math.floor(ms / 60000);
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${mm}m`;
  return `${mm}m`;
}
const toLocalInput = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), 3200);
}
const gameOver = () => Date.now() >= END.getTime();

// ------------------------------------------------------------ state
let store;
let state = { households: [], moves: [] };
let byId = new Map(); // every move (deleted ones too), by id
let map, layer, fitted = false;
let replayStep = null; // null = show everything
let replayTimer = null;
const colorOf = new Map();

boot();

async function boot() {
  tickCountdown();
  setInterval(tickCountdown, 1000);
  setInterval(() => store && render(), 60000); // keep "held for" times fresh

  try {
    store = await createStore();
  } catch (e) {
    console.error(e);
    $("#join").hidden = false;
    $("#join").innerHTML = `<div class="card"><h2>Couldn't connect</h2><p>Check the Firebase settings in <code>js/config.js</code>.</p><p class="muted">${esc(e.message)}</p></div>`;
    return;
  }

  if (isDemo) {
    $("#demoBanner").hidden = false;
    $("#btnSample").onclick = () => { store.loadSample(); fitted = false; toast("Sample game loaded 🐄"); };
    $("#btnReset").onclick = () => { store.reset(); fitted = false; };
  }

  if (store.mode === "firebase" && !store.member) showJoin();
  else start();
}

function showJoin() {
  $("#join").hidden = false;
  $("#joinForm").onsubmit = async (e) => {
    e.preventDefault();
    $("#jErr").textContent = "";
    $("#jBtn").disabled = true;
    try {
      await store.join($("#jCode").value.trim(), $("#jName").value.trim());
      $("#join").hidden = true;
      start();
    } catch (err) {
      console.error(err);
      $("#jErr").textContent = err.message || "Couldn't join. Try again.";
    } finally {
      $("#jBtn").disabled = false;
    }
  };
}

function start() {
  $("#app").hidden = false;
  if (store.isAdmin) {
    store.migrateLegacy()
      .then((n) => n && toast(`Updated ${n} older move${n === 1 ? "" : "s"} for the new rules`))
      .catch((e) => console.warn("migration:", e));
  }
  $("#whoami").innerHTML = (store.mode === "firebase"
    ? `Playing as <b>${esc(store.member?.name)}</b>${store.isAdmin ? " (admin)" : ""} · Player ID: <code>${esc(store.uid)}</code>`
    : "") + (store.isAdmin ? ` · <a href="admin.html" class="admin-link">⚙️ Admin page</a>` : "");
  initTabs();
  initMap();
  initLogDialog();
  initHistoryPhotos();
  store.subscribe((data, err) => {
    if (err) { console.error(err); toast("Connection problem: " + err.message); return; }
    state = data;
    byId = new Map(state.moves.map((m) => [m.id, m]));
    render();
  });
}

// ------------------------------------------------------------ derived data
// Deleted (withdrawn) steals are left out of everything except the History list.
function timeline() {
  const moves = state.moves.filter((m) => !m.cancelled).sort((a, b) => a.at - b.at);
  const cap = new Date(Math.min(Date.now(), END.getTime()));
  return moves.map((m, i) => {
    const next = moves[i + 1];
    const end = next ? next.at : cap;
    return { ...m, n: i + 1, end, held: Math.max(0, Math.min(end, END) - m.at), current: !next };
  });
}
// A steal stays secret (no yard, thief, note or photo, only the time) until 12 hours after the
// NEXT steal was logged, or until the game ends. The database enforces this; the app mirrors it
// so admins (who can read everything) see the same thing as everyone else.
function isSecret(m) {
  if (!m) return false;
  if (!m.details) return true;
  if (gameOver()) return false;
  if (m.legacy) return !!m.current; // moves from before the upgrade: only the latest is hidden
  const t = revealTime(m, byId);
  return !t || t.getTime() > Date.now();
}
function secretNote(m) {
  const t = revealTime(m, byId);
  return t
    ? `Details will be revealed ${fmtWhen(t)}, ${REVEAL_DELAY_HOURS} hours after the next steal was logged.`
    : `Details stay hidden until ${REVEAL_DELAY_HOURS} hours after ${COW} is stolen again, or until the game ends.`;
}
const canDelete = (m) => !m.cancelled && !gameOver()
  && (store.isAdmin || (m.mine && deleteDeadline(m) > new Date()));
const SECRET_COLOR = "#8a7f74";
const SECRET_YARD = "🤫 A secret yard";

function color(hid) {
  if (!colorOf.has(hid)) colorOf.set(hid, PALETTE[colorOf.size % PALETTE.length]);
  return colorOf.get(hid);
}

// ------------------------------------------------------------ render
function render() {
  const tl = timeline();
  // stable colors by first appearance
  tl.forEach((m) => color(m.householdId));
  renderHero(tl);
  renderMap(tl);
  renderHistory(tl);
  renderBoard(tl);
  renderSitOut();
  $("#btnLog").disabled = gameOver() && !store.isAdmin;
}

// ------------------------------------------------------------ no instant steal-backs
// Shown to the person who logged the steal Tinsel was just taken from. Uses only what they can
// already see (their own steal + public steal times), so it never reveals where Tinsel went.
const myStealBack = () => (gameOver() ? null : stealBack(state.moves, store.uid));
function renderSitOut() {
  const el = $("#sitOut");
  const sb = myStealBack();
  if (!sb) { el.hidden = true; return; }
  const yard = sb.from.householdName ? `<b>${esc(sb.from.householdName)}</b>` : "your yard";
  el.hidden = false;
  if (sb.blocked()) {
    el.className = "card sitout";
    el.innerHTML = `<b>🚫 Sit this one out</b>
      <p>${COW} was taken from ${yard} ${fmtWhen(sb.taken.at)}. No instant steal-backs: you can't take the very next steal.</p>
      <p class="muted small">You're clear at midnight, or as soon as someone else steals ${COW}.</p>`;
  } else {
    el.className = "card sitout clear";
    el.innerHTML = `<b>✅ You're clear to steal</b>
      <p class="muted small">${COW} was taken from ${yard} ${fmtWhen(sb.taken.at)}, but it's a new day now.</p>`;
  }
}

function renderHero(tl) {
  const hero = $("#heroText");
  const box = $("#hero");
  const photoFor = (m) => {
    const shown = $("#heroPhoto img")?.dataset.photo;
    if (m && m.photo && shown === m.id) return;
    $("#heroPhoto").innerHTML = m && m.photo
      ? `<button type="button" class="ph ph-loading hero-ph" data-open-photo="${esc(m.id)}" aria-label="View photo"><img data-photo="${esc(m.id)}" alt="Tinsel at ${esc(m.householdName)}" /></button>` : "";
    fillPhotos($("#heroPhoto"), store);
  };
  if (!tl.length) {
    hero.innerHTML = `<p class="eyebrow">Where's ${COW}?</p><h2>Not placed yet</h2>
      <p>Log the starting yard to kick off the game.</p>`;
    photoFor(null);
    return;
  }
  if (gameOver()) {
    const final = [...tl].reverse().find((m) => m.at <= END) || tl[tl.length - 1];
    hero.innerHTML = `<p class="eyebrow">Game over</p>
      <h2>🏆 ${esc(final.householdName)} wins!</h2>
      <p>${COW} was in their yard at 9:00 AM on December 26th. Merry Christmas, cow thieves! 🎄</p>`;
    box.classList.add("winner");
    photoFor(final);
    return;
  }
  const cur = tl[tl.length - 1];
  box.classList.remove("winner");
  photoFor(null);
  hero.innerHTML = `<p class="eyebrow">Where's ${COW}?</p>
    <h2>🤫 It's a secret!</h2>
    <p>${cur.type === "start" ? "Placed" : "Last stolen"} <b>${fmtWhen(cur.at)}</b> — go find ${COW}!</p>
    <p class="held">Held for <b>${fmtDur(Date.now() - cur.at)}</b> · ${tl.length - 1} steal${tl.length === 2 ? "" : "s"} so far</p>`;
}

// ------------------------------------------------------------ map
function initMap() {
  map = L.map("map", { scrollWheelZoom: false })
    .setView(GAME.mapCenter || [39.8283, -98.5795], GAME.mapCenter ? GAME.mapZoom : 4);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  layer = L.layerGroup().addTo(map);

  const slider = $("#slider");
  slider.oninput = () => {
    stopReplay();
    goToStep(+slider.value);
  };
  $("#btnPlay").onclick = () => (replayTimer ? stopReplay() : playReplay());
  $("#btnBack").onclick = () => { stopReplay(); stepBy(-1); };
  $("#btnFwd").onclick = () => { stopReplay(); stepBy(1); };
  wirePhotoClicks($("#stepInfo"), store, captionFor);
  map.on("popupopen", (e) => fillPhotos(e.popup.getElement(), store));
  wirePhotoClicks($("#map"), store, captionFor);
}

// replayStep: null = "Now" (everything shown); otherwise show stops 1..replayStep
const currentStep = (n) => (replayStep == null ? n : Math.min(replayStep, n));
function goToStep(step, follow = true) {
  const n = timeline().length;
  if (!n) return;
  step = Math.max(1, Math.min(step, n));
  replayStep = step >= n ? null : step;
  renderMap(timeline(), follow);
}
function stepBy(d) {
  const n = timeline().length;
  if (n) goToStep(currentStep(n) + d);
}

function playReplay() {
  const n = timeline().length;
  if (n < 2) return;
  // Continue from where you stepped to, or start over from the beginning.
  if (replayStep == null || replayStep >= n) replayStep = 1;
  $("#btnPlay").textContent = "⏸";
  renderMap(timeline(), true);
  replayTimer = setInterval(() => {
    const total = timeline().length;
    replayStep++;
    if (replayStep >= total) { replayStep = null; stopReplay(); }
    renderMap(timeline(), true);
  }, 1300);
}
function stopReplay() {
  clearInterval(replayTimer);
  replayTimer = null;
  $("#btnPlay").textContent = "▶";
}

function captionFor(id) {
  const m = state.moves.find((x) => x.id === id);
  if (!m) return "";
  return `${m.householdName} · ${m.type === "start" ? "Starting yard" : "stolen by " + whoStole(m)} · ${fmtWhen(m.at)}`;
}

function renderStepInfo(tl, upto) {
  const el = $("#stepInfo");
  const m = tl[upto - 1];
  if (!m) { el.innerHTML = ""; return; }
  $("#btnBack").disabled = upto <= 1;
  $("#btnFwd").disabled = replayStep == null;
  if (isSecret(m)) {
    el.innerHTML = `<div>
      <div class="step-title"><span class="step-n" style="background:${SECRET_COLOR}">#${m.n}</span>
        ${m.type === "start" ? "🎄 Started at" : "🐄 → "} <b>${SECRET_YARD}</b>${m.current ? ' <span class="pill">Now</span>' : ""}</div>
      <div class="muted">${m.type === "start" ? "Placed" : "Stolen"} ${fmtWhen(m.at)}${m.current ? "" : ` · held ${fmtDur(m.held)}`}</div>
      <div class="muted small">${secretNote(m)}</div>
    </div>`;
    return;
  }
  el.innerHTML = `
    ${m.photo ? `<button type="button" class="ph ph-loading step-ph" data-open-photo="${esc(m.id)}" aria-label="View photo"><img data-photo="${esc(m.id)}" alt="" /></button>` : ""}
    <div>
      <div class="step-title"><span class="step-n" style="background:${color(m.householdId)}">#${m.n}</span>
        ${m.type === "start" ? "🎄 Started at" : "🐄 → "} <b>${esc(m.householdName)}</b>${replayStep == null ? ' <span class="pill">Now</span>' : ""}</div>
      <div class="muted">${m.type === "start" ? "Game kickoff" : `Stolen by <b>${esc(whoStole(m))}</b>`} · ${fmtWhen(m.at)} · held ${fmtDur(m.held)}</div>
      ${m.note ? `<div class="step-note">“${esc(m.note)}”</div>` : ""}
    </div>`;
  fillPhotos(el, store);
}

function renderMap(tl, follow = false) {
  if (!map) return;
  const slider = $("#slider");
  slider.max = Math.max(tl.length, 1);
  if (replayStep != null && replayStep >= tl.length) replayStep = null;
  const upto = currentStep(tl.length);
  slider.value = Math.max(upto, 1);
  renderStepInfo(tl, upto);
  if (!tl.length) { $("#btnBack").disabled = $("#btnFwd").disabled = $("#btnPlay").disabled = true; }
  else $("#btnPlay").disabled = tl.length < 2;
  const shown = tl.slice(0, upto);
  const last = shown[shown.length - 1];
  $("#sliderLabel").textContent = !tl.length ? "No moves yet"
    : replayStep == null ? "Now" : `#${upto} · ${last.at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;

  layer.clearLayers();
  // Never draw the secret (current) stop, its pin, or the path leading to it.
  const visible = shown.filter((m) => !isSecret(m));
  const lastVisible = visible.length === shown.length ? last : null; // null → no 🐄 pin
  if (!visible.length) return;

  // Path between stops
  if (visible.length > 1) {
    const pts = visible.map((m) => [m.lat, m.lng]);
    L.polyline(pts, { color: "#fff", weight: 7, opacity: 0.8 }).addTo(layer);
    L.polyline(pts, { color: "#a61e2a", weight: 3.5, dashArray: "8 7" }).addTo(layer);
    // little direction arrows at segment midpoints
    for (let i = 1; i < visible.length; i++) {
      const a = visible[i - 1], b = visible[i];
      if (a.lat === b.lat && a.lng === b.lng) continue;
      const ang = bearing(a, b);
      L.marker([(a.lat + b.lat) / 2, (a.lng + b.lng) / 2], {
        interactive: false,
        icon: L.divIcon({ className: "arrow", html: `<span style="transform:rotate(${ang}deg)">➤</span>`, iconSize: [18, 18] }),
      }).addTo(layer);
    }
  }

  // One marker per yard, listing the stop numbers it has had
  const byYard = new Map();
  visible.forEach((m) => {
    const k = m.householdId || `${m.lat},${m.lng}`;
    if (!byYard.has(k)) byYard.set(k, []);
    byYard.get(k).push(m);
  });
  byYard.forEach((visits, k) => {
    const v0 = visits[0];
    const isCur = !!lastVisible && visits.includes(lastVisible);
    const nums = visits.map((v) => v.n).join(", ");
    const html = isCur
      ? `<div class="cow-pin"><span>🐄</span></div>`
      : `<div class="stop-pin" style="--c:${color(v0.householdId)}">${esc(nums)}</div>`;
    const w = isCur ? 46 : Math.max(26, 12 + nums.length * 7);
    const mk = L.marker([v0.lat, v0.lng], {
      zIndexOffset: isCur ? 1000 : 0,
      icon: L.divIcon({ className: "", html, iconSize: [w, isCur ? 46 : 26], iconAnchor: [w / 2, isCur ? 40 : 13] }),
    }).addTo(layer);
    mk.bindPopup(`<b>${esc(v0.householdName)}</b>${isCur ? ` <span class="pill">${COW} is here</span>` : ""}
      <ul class="pop">${visits.map((v) => `<li>#${v.n} · ${fmtWhen(v.at)}<br><small>${v.type === "start" ? "Starting yard" : "Stolen by " + esc(whoStole(v))} · held ${fmtDur(v.held)}</small>
        ${v.photo ? `<button type="button" class="ph ph-loading pop-ph" data-open-photo="${esc(v.id)}" aria-label="View photo"><img data-photo="${esc(v.id)}" alt="" /></button>` : ""}</li>`).join("")}</ul>`);
  });

  if (follow && lastVisible) {
    if (!map.getBounds().pad(-0.15).contains([lastVisible.lat, lastVisible.lng])) map.panTo([lastVisible.lat, lastVisible.lng]);
  } else if (!fitted && map.getContainer().offsetWidth > 0) { // wait until the Map tab is visible
    fitted = true;
    const pts = tl.filter((m) => !isSecret(m)).map((m) => [m.lat, m.lng]);
    const b = L.latLngBounds(pts);
    if (pts.length === 1) map.setView(b.getCenter(), GAME.mapZoom || 16);
    else map.fitBounds(b.pad(0.25), { maxZoom: 18 });
  }
}

function bearing(a, b) {
  // screen-ish angle: 0deg = pointing right (east), clockwise positive
  const dx = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  const dy = b.lat - a.lat;
  return (-Math.atan2(dy, dx) * 180) / Math.PI;
}

// ------------------------------------------------------------ history
// Deleted steals stay on the record; they're hidden from the list unless "Show deleted steals" is on.
let showDeleted = false;
try { showDeleted = localStorage.getItem("tinsel-show-deleted") === "1"; } catch {}

function deletedCard(m) {
  const who = m.cancelledByName || "Someone";
  return `<li class="card hist deleted">
      <div class="num">🗑</div>
      <div class="body">
        <div class="line1">Deleted steal</div>
        <div class="line2"><b>${esc(who)}</b> logged a steal${m.createdAt ? ` ${fmtWhen(m.createdAt)}` : ""}${m.cancelledAt ? ` and deleted it ${fmtWhen(m.cancelledAt)}` : " and deleted it"}.</div>
        <div class="line3">Claimed steal time: ${fmtWhen(m.at)}</div>
      </div>
    </li>`;
}

function deleteButton(m) {
  if (!canDelete(m)) return "";
  const until = deleteDeadline(m);
  const title = store.isAdmin ? "Delete this entry" : `Delete this entry (you can until ${until ? fmtWhen(until) : `${REVEAL_DELAY_HOURS} hours after logging`})`;
  return `<button class="del" data-del="${esc(m.id)}" title="${esc(title)}" aria-label="Delete entry #${m.n}">✕</button>`;
}

function renderHistory(tl) {
  const el = $("#history");
  const deleted = state.moves.filter((m) => m.cancelled);
  const toggle = $("#showDeletedWrap");
  toggle.hidden = !deleted.length;
  $("#deletedCount").textContent = deleted.length ? `(${deleted.length})` : "";
  const box = $("#showDeleted");
  box.checked = showDeleted;
  box.onchange = () => {
    showDeleted = box.checked;
    try { localStorage.setItem("tinsel-show-deleted", showDeleted ? "1" : "0"); } catch {}
    renderHistory(timeline());
  };

  const items = [...tl, ...(showDeleted ? deleted : [])].sort((a, b) => b.at - a.at);
  if (!items.length) { el.innerHTML = `<li class="empty card">No moves yet. ${COW} is waiting patiently.</li>`; return; }
  el.innerHTML = items.map((m) => {
    if (m.cancelled) return deletedCard(m);
    if (isSecret(m)) {
      return `<li class="card hist secret" style="--c:${SECRET_COLOR}">
      <div class="num">#${m.n}</div>
      <div class="body">
        <div class="line1">${m.type === "start" ? "🎄 Started at" : "🐄 → "} <b>${SECRET_YARD}</b></div>
        <div class="line2">${m.type === "start" ? "Placed" : "Stolen"} ${fmtWhen(m.at)}</div>
        ${m.current ? `<div class="line3"><span class="pill">Holding now · ${fmtDur(m.held)}</span></div>` : ""}
        <p class="secret-note">${secretNote(m)}</p>
        ${m.mine && m.householdName ? `<p class="secret-note mine">Only you can see this: you logged ${COW} at <b>${esc(m.householdName)}</b>.</p>` : ""}
      </div>
      ${deleteButton(m)}
    </li>`;
    }
    return `<li class="card hist" style="--c:${color(m.householdId)}">
      <div class="num">#${m.n}</div>
      <div class="body">
        <div class="line1">${m.type === "start" ? "🎄 Started at" : "🐄 → "} <b>${esc(m.householdName)}</b></div>
        <div class="line2">${m.type === "start" ? "Game kickoff" : `Stolen by <b>${esc(whoStole(m))}</b>`} · ${fmtWhen(m.at)}</div>
        <div class="line3">${m.current && !gameOver() ? `<span class="pill">Holding now · ${fmtDur(m.held)}</span>` : `Held ${fmtDur(m.held)}`}</div>
        ${m.note ? `<p class="note">“${esc(m.note)}”</p>` : ""}
        ${photoActions(m)}
      </div>
      ${m.photo ? `<button type="button" class="ph ph-loading hist-ph" data-open-photo="${esc(m.id)}" aria-label="View photo"><img data-photo="${esc(m.id)}" alt="Photo for move #${m.n}" loading="lazy" /></button>` : ""}
      ${deleteButton(m)}
    </li>`;
  }).join("");
  fillPhotos(el, store);
  revealPhotoManagers(el);
  el.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.armed) {
        try { await store.withdrawMove(b.dataset.del); toast("Entry deleted. It still shows under “Show deleted steals”."); }
        catch (e) {
          toast(String(e.code || "").includes("permission")
            ? `Too late to delete. Steals can only be deleted within ${REVEAL_DELAY_HOURS} hours of logging them.`
            : "Couldn't delete: " + e.message);
        }
      } else {
        b.dataset.armed = "1"; b.textContent = "Delete?"; b.classList.add("armed");
        setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = "✕"; b.classList.remove("armed"); } }, 3000);
      }
    };
  });
}

// ------------------------------------------------------------ history photos
// One persistent hidden file input, so a re-render while the picker is open can't lose the choice.
const uploading = new Set();
let photoTarget = null;

const canAddPhotos = () => store.isAdmin || !gameOver();
// Replace/remove: admins, the person who logged the move, or (checked after loading) the uploader.
const canManagePhoto = (m) => store.isAdmin || m.createdBy === store.uid;

function photoActions(m) {
  if (uploading.has(m.id)) return `<div class="hist-actions"><span class="uploading">⏳ Uploading photo…</span></div>`;
  if (!m.photo) {
    return canAddPhotos()
      ? `<div class="hist-actions"><button type="button" class="chip" data-add-photo="${esc(m.id)}">📷 Add photo</button></div>` : "";
  }
  if (!canAddPhotos() && !store.isAdmin) return "";
  return `<div class="hist-actions ph-manage" data-manage="${esc(m.id)}" ${canManagePhoto(m) ? "" : "hidden"}>
      <button type="button" class="chip" data-add-photo="${esc(m.id)}">🔄 Replace photo</button>
      <button type="button" class="chip chip-del" data-del-photo="${esc(m.id)}">Remove photo</button>
    </div>`;
}

// Show replace/remove to the person who uploaded the photo, once we know who that was.
function revealPhotoManagers(root) {
  root.querySelectorAll(".ph-manage[hidden]").forEach(async (el) => {
    const info = await store.getPhotoInfo(el.dataset.manage);
    if (info && info.createdBy === store.uid) el.hidden = false;
  });
}

function initHistoryPhotos() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.hidden = true;
  document.body.appendChild(input);

  $("#history").addEventListener("click", (e) => {
    const add = e.target.closest("[data-add-photo]");
    if (add) {
      photoTarget = add.dataset.addPhoto;
      input.value = "";
      input.click();
      return;
    }
    const del = e.target.closest("[data-del-photo]");
    if (del) {
      if (!del.dataset.armed) {
        del.dataset.armed = "1"; del.textContent = "Tap again to remove"; del.classList.add("armed");
        setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = "Remove photo"; del.classList.remove("armed"); } }, 3000);
        return;
      }
      removeRowPhoto(del.dataset.delPhoto);
    }
  });

  input.onchange = async () => {
    const file = input.files[0];
    const id = photoTarget;
    photoTarget = null;
    if (!file || !id) return;
    const m = state.moves.find((x) => x.id === id);
    if (!m) return;
    uploading.add(id);
    renderHistory(timeline());
    try {
      const data = await compressImage(file);
      await store.setPhoto(id, data);
      if (!m.photo) await store.setPhotoFlag(id, true);
      m.photo = true;
      toast("Photo added 📷");
    } catch (err) {
      console.error(err);
      toast(String(err.code || "").includes("permission")
        ? "Not allowed — someone may have just added a photo, or the game is over."
        : "Couldn't add photo: " + err.message);
    } finally {
      uploading.delete(id);
      // force every copy of this photo on the page to reload
      document.querySelectorAll(`img[data-photo="${CSS.escape(id)}"]`).forEach((i) => delete i.dataset.loaded);
      render();
      fillPhotos(document.body, store);
    }
  };
}

async function removeRowPhoto(id) {
  try {
    await store.deletePhoto(id);
    await store.setPhotoFlag(id, false);
    const m = state.moves.find((x) => x.id === id);
    if (m) m.photo = false;
    toast("Photo removed");
    render();
  } catch (err) {
    toast("Couldn't remove photo: " + (err.message || err));
  }
}

// ------------------------------------------------------------ standings
const TOP_THIEVES = 10;
let showAllThieves = false;

function renderBoard(tlAll) {
  const tl = tlAll.filter((m) => !isSecret(m)); // secret stops aren't counted until they're revealed

  // Top cow thieves — every person in a crew gets credit for the steal.
  const thieves = new Map();
  tl.filter((m) => m.type === "steal").forEach((m) => {
    const crew = thievesOf(m);
    crew.forEach((name) => {
      const k = normKey(name);
      const t = thieves.get(k) || { name, n: 0, solo: 0 };
      t.n++; if (crew.length === 1) t.solo++;
      thieves.set(k, t);
    });
  });
  const ts = [...thieves.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const shownTs = showAllThieves ? ts : ts.slice(0, TOP_THIEVES);
  $("#boardThieves").innerHTML = ts.length ? shownTs.map((t, i) => `<li class="bar-row">
      <span><span class="rank">${["🥇", "🥈", "🥉"][i] || `${i + 1}.`}</span> ${esc(t.name)}
        <small class="muted">${t.solo === t.n ? "solo" : t.solo ? `${t.solo} solo · ${t.n - t.solo} with a crew` : "with a crew"}</small></span>
      <b>${t.n} steal${t.n === 1 ? "" : "s"}</b></li>`).join("")
    : `<li class="muted">No steals yet.</li>`;
  const more = $("#btnMoreThieves");
  more.hidden = ts.length <= TOP_THIEVES;
  more.textContent = showAllThieves ? "Show top 10" : `Show all ${ts.length} thieves`;
  more.setAttribute("aria-expanded", showAllThieves);
  more.onclick = () => { showAllThieves = !showAllThieves; renderBoard(timeline()); };

  // Times with Tinsel, per yard (a count of stops, not time held).
  const yards = new Map();
  tl.forEach((m) => {
    const y = yards.get(m.householdId) || { name: m.householdName, id: m.householdId, visits: 0 };
    y.visits++; yards.set(m.householdId, y);
  });
  const ys = [...yards.values()].sort((a, b) => b.visits - a.visits || a.name.localeCompare(b.name));
  const maxV = Math.max(1, ...ys.map((y) => y.visits));
  $("#boardYards").innerHTML = ys.length ? ys.map((y) => `<li>
      <div class="bar-row"><span><span class="dot" style="background:${color(y.id)}"></span>${esc(y.name)}</span><b>${y.visits} time${y.visits === 1 ? "" : "s"}</b></div>
      <div class="bar"><span style="width:${(y.visits / maxV) * 100}%;background:${color(y.id)}"></span></div></li>`).join("")
    : `<li class="muted">No data yet.</li>`;
}

// ------------------------------------------------------------ tabs
let historyWired = false;
function initTabs() {
  if (!historyWired) { historyWired = true; wirePhotoClicks($("#history"), store, captionFor); wirePhotoClicks($("#heroPhoto"), store, captionFor); }
  $$(".tabs [data-tab]").forEach((b) => {
    b.onclick = () => {
      $$(".tabs [data-tab]").forEach((x) => x.setAttribute("aria-selected", x === b));
      $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== b.dataset.tab));
      if (b.dataset.tab === "map") setTimeout(() => { map.invalidateSize(); renderMap(timeline()); }, 50);
    };
  });
}

// ------------------------------------------------------------ countdown
function tickCountdown() {
  const el = $("#countdown");
  const ms = END - Date.now();
  if (ms <= 0) { el.innerHTML = `<b>Game over</b><small>🏆 Dec 26 · 9 AM</small>`; return; }
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  el.innerHTML = `<b>${d}d ${h}h ${m}m ${String(sec).padStart(2, "0")}s</b><small>until the 9 AM Dec 26 deadline</small>`;
}

// ------------------------------------------------------------ log dialog
let pickMap, pickMarker, picked = null;
let photoData = null;
let thiefTags;

function initLogDialog() {
  const dlg = $("#logDlg");
  $("#btnLog").onclick = openLog;
  $("#btnCancel").onclick = () => dlg.close();
  $("#fHouse").onchange = onHouseChange;
  $$('input[name="type"]').forEach((r) => (r.onchange = onTypeChange));
  ["#fHouse", "#fAt"].forEach((s) => $(s).addEventListener("input", updateWarnings));
  $("#btnGeocode").onclick = geocode;
  $("#btnGps").onclick = useGps;
  $("#logForm").onsubmit = onSave;
  // Suggestions come from names already logged (leaving out the secret current steal).
  thiefTags = createTagInput($("#fThieves"), {
    label: "Who stole Tinsel",
    placeholder: "Type a name, pick a suggestion…",
    suggest: () => nameIndex(timeline().filter((m) => !isSecret(m))),
  });
  $("#fPhoto").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    $("#photoPick span").textContent = "Shrinking photo…";
    try {
      photoData = await compressImage(file);
      $("#photoImg").src = photoData;
      $("#photoPreview").hidden = false;
      $("#photoPick").hidden = true;
      $("#fErr").textContent = "";
    } catch (err) {
      photoData = null;
      $("#fErr").textContent = err.message;
    } finally {
      $("#photoPick span").textContent = "📷 Add a photo of Tinsel in their yard";
      e.target.value = "";
    }
  };
  $("#btnPhotoRemove").onclick = clearPhoto;
}

function openLog() {
  const tl = timeline();
  const form = $("#logForm");
  form.reset();
  $("#fErr").textContent = "";
  picked = null;
  clearPhoto();
  form.querySelector(`input[value="${tl.length ? "steal" : "start"}"]`).checked = true;
  const opts = [...state.households].sort((a, b) => a.name.localeCompare(b.name))
    .map((h) => `<option value="${esc(h.id)}">${esc(h.name)}${h.address ? " — " + esc(h.address) : ""}</option>`);
  $("#fHouse").innerHTML = `<option value="" disabled selected>Choose a yard…</option>${opts.join("")}<option value="__new">➕ A new yard…</option>`;
  if (!state.households.length) $("#fHouse").value = "__new";
  thiefTags.set(store.member?.name ? [store.member.name] : []);
  $("#fAt").value = toLocalInput(new Date());
  onTypeChange();
  $("#logDlg").showModal();
  onHouseChange();
}

function clearPhoto() {
  photoData = null;
  $("#photoImg").removeAttribute("src");
  $("#photoPreview").hidden = true;
  $("#photoPick").hidden = false;
}

function onTypeChange() {
  const start = $('input[name="type"]:checked').value === "start";
  $("#thiefLabel").textContent = start ? "Who placed Tinsel?" : `Who stole ${COW}? (add everyone in the crew)`;
  updateWarnings();
}

function onHouseChange() {
  const isNew = $("#fHouse").value === "__new";
  $("#newHouse").hidden = !isNew;
  $("#fHName").required = isNew;
  if (isNew) {
    if (!pickMap) {
      const c = map.getCenter();
      pickMap = L.map("pickMap", { scrollWheelZoom: false }).setView(c, Math.max(map.getZoom(), 15));
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap" }).addTo(pickMap);
      pickMap.on("click", (e) => setPick(e.latlng.lat, e.latlng.lng));
    }
    setTimeout(() => pickMap.invalidateSize(), 60);
    if (pickMarker) { pickMarker.remove(); pickMarker = null; }
  }
  updateWarnings();
}

function setPick(lat, lng, zoom) {
  picked = { lat, lng };
  if (!pickMarker) {
    pickMarker = L.marker([lat, lng], { draggable: true }).addTo(pickMap);
    pickMarker.on("dragend", () => { const p = pickMarker.getLatLng(); picked = { lat: p.lat, lng: p.lng }; });
  } else pickMarker.setLatLng([lat, lng]);
  if (zoom) pickMap.setView([lat, lng], zoom);
  $("#pickHint").textContent = "📌 Pin placed — drag it if it's not quite on the yard.";
}

async function geocode() {
  const q = $("#fHAddr").value.trim();
  if (!q) { $("#fErr").textContent = "Type an address first."; return; }
  $("#btnGeocode").disabled = true;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`, { headers: { Accept: "application/json" } });
    const [hit] = await r.json();
    if (!hit) { $("#fErr").textContent = "Couldn't find that address — tap the map instead."; return; }
    $("#fErr").textContent = "";
    setPick(+hit.lat, +hit.lon, 18);
  } catch {
    $("#fErr").textContent = "Address lookup failed — tap the map instead.";
  } finally { $("#btnGeocode").disabled = false; }
}

function useGps() {
  if (!navigator.geolocation) { $("#fErr").textContent = "Location isn't available on this device."; return; }
  $("#btnGps").disabled = true;
  navigator.geolocation.getCurrentPosition(
    (p) => { $("#btnGps").disabled = false; $("#fErr").textContent = ""; setPick(p.coords.latitude, p.coords.longitude, 18); },
    () => { $("#btnGps").disabled = false; $("#fErr").textContent = "Couldn't get your location — tap the map instead."; },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

function updateWarnings() {
  const tl = timeline();
  const hid = $("#fHouse").value;
  const type = $('input[name="type"]:checked')?.value;
  const at = $("#fAt").value ? new Date($("#fAt").value) : new Date();
  const w = [];
  const cur = tl[tl.length - 1], prev = tl[tl.length - 2];
  if (type === "steal" && !tl.length) w.push(`No starting yard yet — consider choosing “Starting yard”.`);
  if (type === "steal" && prev && prev.householdId && hid === prev.householdId)
    w.push(`⚠️ That looks like an instant steal-back — the rules say no!`);
  if (type === "steal" && !gameOver() && isStealBack(state.moves, store.uid, at)) w.push(`🚫 ${COW} was just taken from your yard, so you can't log the very next steal until midnight.`);
  if (at > END) w.push(`That time is after the 9 AM Dec 26 deadline.`);
  if (at - Date.now() > 10 * 60e3) w.push(`That time is in the future. Use the time ${COW} was actually stolen.`);
  if (cur && at < cur.at) w.push(`That time is earlier than the latest move — it'll be inserted into the history.`);
  $("#warn").innerHTML = w.map(esc).join("<br>");
}

async function onSave(e) {
  e.preventDefault();
  const err = $("#fErr");
  err.textContent = "";
  const type = $('input[name="type"]:checked').value;
  thiefTags.commit();
  const thieves = thiefTags.get();
  const note = $("#fNote").value.trim();
  const at = new Date($("#fAt").value);
  let hid = $("#fHouse").value;
  if (!hid) { err.textContent = "Choose where Tinsel is now."; return; }
  if (!thieves.length) { err.textContent = "Who did it? Add at least one name."; thiefTags.focus(); return; }
  if (isNaN(at)) { err.textContent = "Pick a valid time."; return; }
  if (at - Date.now() > 10 * 60e3) { err.textContent = "That time is in the future."; return; }
  if (type === "steal" && !timeline().length) { err.textContent = `Log the starting yard first (choose “Starting yard”).`; return; }
  if (type === "steal" && !gameOver() && !store.isAdmin && isStealBack(state.moves, store.uid, at)) { // admins can still fix records
    err.textContent = `No instant steal-backs: ${COW} was just taken from your yard. You can log a steal after midnight, or once someone else steals ${COW}.`;
    return;
  }

  $("#btnSave").disabled = true;
  try {
    let h;
    if (hid === "__new") {
      const name = $("#fHName").value.trim();
      if (!name) { err.textContent = "Give the new yard a name."; return; }
      if (!picked) { err.textContent = "Place the yard on the map (find address, use location, or tap the map)."; return; }
      h = { name, address: $("#fHAddr").value.trim(), lat: picked.lat, lng: picked.lng };
      hid = await store.addHousehold(h);
    } else {
      h = state.households.find((x) => x.id === hid);
    }
    $("#btnSave").textContent = photoData ? "Uploading…" : "Saving…";
    await store.addMove({ type, householdId: hid, householdName: h.name, lat: h.lat, lng: h.lng, thieves, note, at, photoData });
    $("#logDlg").close();
    replayStep = null;
    toast(type === "start" ? `${COW} is in play! 🎄` : `Moo! ${COW} is now at ${h.name} 🐄`);
  } catch (e2) {
    console.error(e2);
    err.textContent = String(e2.code || "").includes("permission")
      ? "Not allowed. It may be an instant steal-back (wait until midnight), the game may be over, or you need to re-join."
      : "Couldn't save: " + e2.message;
  } finally {
    $("#btnSave").disabled = false;
    $("#btnSave").textContent = "Save";
  }
}
