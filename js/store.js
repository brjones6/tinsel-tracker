// Data layer. Uses Firebase (Firestore + anonymous Auth) when configured,
// otherwise a local "demo" store kept in this browser's localStorage.
//
// Each move is stored in two Firestore documents with the same id:
//   moves/{id}    public:  type, at, createdAt, photo, revealBy, prevId, cancelled (+ cancelledAt, cancelledByName)
//   secrets/{id}  private: householdId, householdName, lat, lng, thief, thieves, note, createdBy, createdByName
// firestore.rules only lets a player read a secret 12 hours after the NEXT steal was logged
// (moves/{id}.revealBy = that steal's id), or if they logged it, or after the game ends.
// subscribe() hands the app merged moves: the public fields, plus the private ones when
// they're readable (`details: true`). Moves logged before this split (`legacy: true`) still
// have everything in moves/{id} until an admin opens the app, which migrates them.
import { firebaseConfig, GAME } from "./config.js";
import { dedupe, fmtNames } from "./names.js";

// Keep in sync with revealDelay() in firestore.rules.
export const REVEAL_DELAY_HOURS = 12;
const DELAY = REVEAL_DELAY_HOURS * 3600e3;

// The steal-back rule's "day" rolls over at midnight US Eastern Standard Time.
// Keep in sync with easternDay() in firestore.rules.
export const DAY_OFFSET_HOURS = -5;
export const dayKey = (d) => Math.floor((d.getTime() + DAY_OFFSET_HOURS * 3600e3) / 86400e3);

const PUBLIC_KEYS = ["type", "at"];
const SECRET_KEYS = ["householdId", "householdName", "lat", "lng", "thief", "thieves", "note", "createdBy", "createdByName"];

// Moves carry `thieves` (array, one per person) plus the older `thief` text, kept in sync.
function withThieves(m) {
  if (!Array.isArray(m.thieves)) return m;
  const thieves = dedupe(m.thieves).slice(0, 10);
  return { ...m, thieves, thief: fmtNames(thieves) };
}

// ---------------------------------------------------------------- reveal helpers (shared with the app)
const counting = (m, byId) => {
  const by = m.revealBy && byId.get(m.revealBy);
  return !!by && !by.cancelled;
};

// When a move's details become public, or null if its 24-hour countdown hasn't started.
export function revealTime(m, byId) {
  if (m.cancelled || !counting(m, byId)) return null;
  const by = byId.get(m.revealBy);
  return by.createdAt ? new Date(by.createdAt.getTime() + DELAY) : null;
}

// Last moment the person who logged a move can still delete it.
export const deleteDeadline = (m) => (m.createdAt ? new Date(m.createdAt.getTime() + DELAY) : null);

// For a new move at time `at`: which earlier move's 24-hour countdown it starts,
// whether it's back-dated (then it reveals itself 12 hours after being logged), and the move it follows.
export function planReveal(moves, at) {
  const byId = new Map(moves.map((m) => [m.id, m]));
  const live = moves.filter((m) => !m.cancelled).sort((a, b) => a.at - b.at);
  const before = live.filter((m) => m.at <= at);
  const prev = before[before.length - 1];
  return {
    revealPrevId: prev && !prev.legacy && !counting(prev, byId) ? prev.id : null,
    selfReveal: live.some((m) => m.at > at),
    prevId: prev ? prev.id : null,
  };
}

// No instant steal-backs: if this player logged the steal that put Tinsel in their yard, and
// Tinsel's latest move took it from there, they can't log the very next steal until midnight.
// Returns { from, taken, blocked } for that situation, or null if it doesn't apply.
//   from  = the move into their yard (theirs), taken = the steal that took Tinsel away
//   blocked(at) = whether a steal at `at` would be refused
export function stealBack(moves, uid) {
  if (!uid) return null;
  const byId = new Map(moves.map((m) => [m.id, m]));
  const live = moves.filter((m) => !m.cancelled).sort((a, b) => a.at - b.at);
  const taken = live[live.length - 1];
  if (!taken || taken.type !== "steal") return null;
  const from = taken.prevId !== undefined ? byId.get(taken.prevId) : live[live.length - 2];
  if (!from || from.createdBy !== uid) return null;
  return { from, taken, blocked: (at = new Date()) => dayKey(at) === dayKey(taken.at) };
}

// Exactly the check firestore.rules makes when this player logs a steal at `at`:
// would it be the very next steal after Tinsel was taken from a yard whose steal they logged?
export function isStealBack(moves, uid, at) {
  if (!uid) return false;
  const byId = new Map(moves.map((m) => [m.id, m]));
  const { prevId } = planReveal(moves, at);
  const n = prevId && byId.get(prevId);
  if (!n || n.type !== "steal" || !n.prevId) return false;
  const p = byId.get(n.prevId);
  return !!p && p.createdBy === uid && dayKey(at) === dayKey(n.at);
}

const SDK = "https://www.gstatic.com/firebasejs/13.4.0";

export const isDemo =
  !firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("PASTE");

export async function createStore() {
  return isDemo ? demoStore() : firebaseStore();
}

// ---------------------------------------------------------------- Firebase
async function firebaseStore() {
  const [appM, authM, fs] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const app = appM.initializeApp(firebaseConfig);
  const auth = authM.getAuth(app);
  const db = fs.getFirestore(app);

  const user = await new Promise((resolve) => {
    const off = authM.onAuthStateChanged(auth, (u) => { off(); resolve(u); });
  });
  let uid = user ? user.uid : null;
  let member = null;
  let admin = false;

  async function loadMembership() {
    if (!uid) return;
    try {
      const m = await fs.getDoc(fs.doc(db, "members", uid));
      member = m.exists() ? m.data() : null;
    } catch { member = null; }
    try {
      const a = await fs.getDoc(fs.doc(db, "admins", uid));
      admin = a.exists();
    } catch { admin = false; }
  }
  await loadMembership();

  const photoCache = new Map(); // moveId -> Promise<{data, createdBy}|null>
  const toDate = (v) => (v && v.toDate ? v.toDate() : v ? new Date(v) : null);
  const endMs = new Date(GAME.endsAt).getTime();
  const gameOver = () => Date.now() >= endMs;
  let latestMoves = []; // last merged list, for planning reveals and admin repairs

  const pickSecret = (m) => Object.fromEntries(SECRET_KEYS.filter((k) => m[k] !== undefined).map((k) => [k, m[k]]));

  return {
    mode: "firebase",
    get uid() { return uid; },
    get member() { return member; },
    get isAdmin() { return admin; },

    async join(code, name) {
      if (!uid) uid = (await authM.signInAnonymously(auth)).user.uid;
      try {
        await fs.setDoc(fs.doc(db, "members", uid), {
          code, name, joinedAt: fs.serverTimestamp(),
        });
      } catch (e) {
        if (String(e.code).includes("permission")) throw new Error("That neighborhood code isn't right.");
        throw e;
      }
      await loadMembership();
    },

    subscribe(cb) {
      let households = [], pub = [], gotH = false, gotM = false;
      const details = new Map();  // moveId -> secret data
      const docSubs = new Map();  // moveId -> unsubscribe (one per revealed move)
      const retryAt = new Map();  // moveId -> ms (after a permission error, e.g. clock skew)
      let bulk = null;            // admins / after the game: one listener on all secrets
      let mine = null;            // players: their own secrets

      const merge = () => pub.map((p) => {
        const legacy = !("cancelled" in p);
        const d = legacy ? null : details.get(p.id);
        const m = { ...p, ...(d || {}), id: p.id, legacy, details: legacy || !!d };
        m.mine = !!uid && m.createdBy === uid;
        return m;
      });
      const emit = () => {
        if (!gotH || !gotM) return;
        latestMoves = merge();
        cb({ households, moves: latestMoves });
      };
      const fail = (err) => cb(null, err);

      const startBulk = () => {
        if (bulk) return;
        mine?.(); mine = null;
        docSubs.forEach((off) => off()); docSubs.clear();
        bulk = fs.onSnapshot(fs.collection(db, "secrets"), (s) => {
          details.clear();
          s.docs.forEach((d) => details.set(d.id, d.data()));
          emit();
        }, fail);
      };

      // Players: listen to each move whose details should be readable by now.
      const syncDocs = () => {
        if (admin || gameOver()) return startBulk();
        const byId = new Map(pub.map((p) => [p.id, p]));
        const now = Date.now();
        const want = new Set(pub.filter((p) => {
          if (!("cancelled" in p)) return false;
          const t = revealTime(p, byId);
          return t && t.getTime() <= now && (retryAt.get(p.id) || 0) <= now;
        }).map((p) => p.id));
        docSubs.forEach((off, id) => {
          if (want.has(id)) return;
          off(); docSubs.delete(id);
          const own = details.get(id)?.createdBy === uid;
          if (!own) details.delete(id);
        });
        want.forEach((id) => {
          if (docSubs.has(id)) return;
          docSubs.set(id, fs.onSnapshot(fs.doc(db, "secrets", id), (d) => {
            if (d.exists()) details.set(id, d.data()); else details.delete(id);
            emit();
          }, () => {
            docSubs.get(id)?.(); docSubs.delete(id);
            retryAt.set(id, Date.now() + 60e3);
          }));
        });
      };

      const u1 = fs.onSnapshot(fs.collection(db, "households"), (s) => {
        households = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        gotH = true; emit();
      }, fail);
      const u2 = fs.onSnapshot(
        fs.query(fs.collection(db, "moves"), fs.orderBy("at")),
        (s) => {
          pub = s.docs.map((d) => {
            const x = d.data({ serverTimestamps: "estimate" });
            return {
              id: d.id, ...x, at: toDate(x.at), createdAt: toDate(x.createdAt),
              ...(x.cancelledAt && { cancelledAt: toDate(x.cancelledAt) }),
            };
          });
          gotM = true;
          syncDocs();
          emit();
        }, fail);

      if (admin || gameOver()) startBulk();
      else if (uid) {
        mine = fs.onSnapshot(fs.query(fs.collection(db, "secrets"), fs.where("createdBy", "==", uid)), (s) => {
          s.docChanges().forEach((c) => {
            if (c.type === "removed") details.delete(c.doc.id);
            else details.set(c.doc.id, c.doc.data());
          });
          emit();
        }, (e) => console.warn("own steals:", e));
      }
      const timer = setInterval(syncDocs, 30e3); // countdowns finishing, game ending

      return () => {
        u1(); u2(); bulk?.(); mine?.(); clearInterval(timer);
        docSubs.forEach((off) => off());
      };
    },

    async addHousehold(h) {
      const ref = await fs.addDoc(fs.collection(db, "households"), {
        name: h.name, address: h.address, lat: h.lat, lng: h.lng,
        createdBy: uid, createdAt: fs.serverTimestamp(),
      });
      return ref.id;
    },

    // Returns the new move's id. If m.photoData (a compressed JPEG data URL) is given,
    // the photo is saved in photos/{moveId}. Starts the 24-hour countdown on the move before it.
    async addMove(m) {
      m = withThieves(m);
      const ref = fs.doc(fs.collection(db, "moves"));
      const { revealPrevId, selfReveal, prevId } = planReveal(latestMoves, m.at);
      const batch = fs.writeBatch(db);
      batch.set(fs.doc(db, "secrets", ref.id), {
        householdId: m.householdId, householdName: m.householdName,
        lat: m.lat, lng: m.lng, thief: m.thief, thieves: m.thieves, note: m.note,
        createdBy: uid, createdByName: member?.name || "",
      });
      batch.set(ref, {
        type: m.type, at: fs.Timestamp.fromDate(m.at), photo: !!m.photoData,
        createdAt: fs.serverTimestamp(), revealBy: selfReveal ? ref.id : null, cancelled: false, prevId,
      });
      if (revealPrevId) batch.update(fs.doc(db, "moves", revealPrevId), { revealBy: ref.id });
      await batch.commit();
      if (m.photoData) {
        try { await this.setPhoto(ref.id, m.photoData); }
        catch (e) { await this.setPhotoFlag(ref.id, false).catch(() => {}); throw e; }
      }
      return ref.id;
    },

    // Players: soft-delete your own move (within 12 hours). It stays in History as a deleted steal,
    // and the 24-hour reveal it started is cancelled.
    async withdrawMove(id) {
      await fs.updateDoc(fs.doc(db, "moves", id), {
        cancelled: true, cancelledAt: fs.serverTimestamp(), cancelledByName: member?.name || "",
      });
    },

    // ---------- photos (stored as compressed JPEG data URLs, one doc per move)
    async setPhoto(moveId, dataUrl) {
      await fs.setDoc(fs.doc(db, "photos", moveId), {
        data: dataUrl, createdBy: uid, createdAt: fs.serverTimestamp(),
      });
      photoCache.set(moveId, Promise.resolve({ data: dataUrl, createdBy: uid }));
    },
    // { data, createdBy } or null
    getPhotoInfo(moveId) {
      if (!photoCache.has(moveId)) {
        photoCache.set(moveId, fs.getDoc(fs.doc(db, "photos", moveId))
          .then((d) => (d.exists() ? { data: d.data().data, createdBy: d.data().createdBy } : null))
          .catch(() => { photoCache.delete(moveId); return null; }));
      }
      return photoCache.get(moveId);
    },
    async getPhoto(moveId) {
      return (await this.getPhotoInfo(moveId))?.data || null;
    },
    // Sets/clears the move's "has a photo" flag (allowed for any member by the rules,
    // but only when it matches whether the photo really exists).
    async setPhotoFlag(moveId, on) {
      await fs.updateDoc(fs.doc(db, "moves", moveId), { photo: on });
    },
    async deletePhoto(moveId) {
      await fs.deleteDoc(fs.doc(db, "photos", moveId));
      photoCache.delete(moveId);
    },

    // ---------- admin-only operations (enforced by firestore.rules)
    async updateMove(id, patch) {
      const p = withThieves({ ...patch });
      if (p.at instanceof Date) p.at = fs.Timestamp.fromDate(p.at);
      const pubPatch = Object.fromEntries(PUBLIC_KEYS.filter((k) => k in p).map((k) => [k, p[k]]));
      if ("cancelled" in p) {
        pubPatch.cancelled = p.cancelled;
        if (!p.cancelled) { pubPatch.cancelledAt = fs.deleteField(); pubPatch.cancelledByName = fs.deleteField(); }
      }
      const secPatch = pickSecret(p);
      const batch = fs.writeBatch(db);
      if (Object.keys(pubPatch).length) batch.update(fs.doc(db, "moves", id), pubPatch);
      if (Object.keys(secPatch).length) batch.set(fs.doc(db, "secrets", id), secPatch, { merge: true });
      await batch.commit();
    },

    // Permanently remove a move. Moves whose countdown it started are handed to the next move.
    async deleteMove(id) {
      await fs.deleteDoc(fs.doc(db, "photos", id)).catch(() => {});
      photoCache.delete(id);
      const live = latestMoves.filter((m) => !m.cancelled && m.id !== id).sort((a, b) => a.at - b.at);
      const gone = latestMoves.find((m) => m.id === id);
      const batch = fs.writeBatch(db);
      latestMoves.filter((m) => m.revealBy === id && m.id !== id).forEach((m) => {
        const next = live.find((x) => x.at >= m.at && x.id !== m.id);
        batch.update(fs.doc(db, "moves", m.id), { revealBy: next ? next.id : null });
      });
      // moves that followed it now follow the move before it
      const before = gone ? live.filter((x) => x.at <= gone.at).pop() : null;
      latestMoves.filter((m) => m.prevId === id).forEach((m) =>
        batch.update(fs.doc(db, "moves", m.id), { prevId: before ? before.id : null }));
      batch.delete(fs.doc(db, "secrets", id));
      batch.delete(fs.doc(db, "moves", id));
      await batch.commit();
    },

    // [{ id, patch }] — used for renaming/merging thieves and converting old entries
    async bulkUpdateMoves(list) {
      for (let i = 0; i < list.length; i += 400) {
        const batch = fs.writeBatch(db);
        list.slice(i, i + 400).forEach(({ id, patch }) =>
          batch.set(fs.doc(db, "secrets", id), pickSecret(withThieves({ ...patch })), { merge: true }));
        await batch.commit();
      }
    },

    // Renaming or moving a yard also updates every move that points at it.
    async updateHousehold(id, patch) {
      const batch = fs.writeBatch(db);
      batch.update(fs.doc(db, "households", id), patch);
      const copy = {};
      if ("name" in patch) copy.householdName = patch.name;
      if ("lat" in patch) copy.lat = patch.lat;
      if ("lng" in patch) copy.lng = patch.lng;
      if (Object.keys(copy).length) {
        const snap = await fs.getDocs(fs.query(fs.collection(db, "secrets"), fs.where("householdId", "==", id)));
        snap.forEach((d) => batch.update(d.ref, copy));
      }
      await batch.commit();
    },

    async deleteHousehold(id) {
      await fs.deleteDoc(fs.doc(db, "households", id));
    },

    async listMembers() {
      const [m, a] = await Promise.all([
        fs.getDocs(fs.collection(db, "members")),
        fs.getDocs(fs.collection(db, "admins")),
      ]);
      const admins = new Set(a.docs.map((d) => d.id));
      return m.docs.map((d) => {
        const x = d.data();
        return { id: d.id, name: x.name, joinedAt: toDate(x.joinedAt), isAdmin: admins.has(d.id) };
      });
    },

    async deleteMember(id) {
      await fs.deleteDoc(fs.doc(db, "members", id));
    },

    async setAdmin(id, on, name = "") {
      const ref = fs.doc(db, "admins", id);
      if (on) await fs.setDoc(ref, { name, addedBy: uid, addedAt: fs.serverTimestamp() });
      else await fs.deleteDoc(ref);
    },

    // One-time upgrade (admins): move each old move's details into secrets/{id}.
    // Returns how many moves were upgraded.
    async migrateLegacy() {
      if (!admin) return 0;
      const snap = await fs.getDocs(fs.collection(db, "moves"));
      const all = snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }))
        .sort((a, b) => toDate(a.at) - toDate(b.at));
      const legacy = all.filter((m) => !("cancelled" in m));
      const live = all.filter((m) => m.cancelled !== true);
      const prevOf = (m) => {
        const before = live.filter((x) => x !== m && toDate(x.at) <= toDate(m.at));
        return before.length ? before[before.length - 1].id : null;
      };
      // Moves saved before steal-back tracking: record which move each one followed.
      const noPrev = all.filter((m) => "cancelled" in m && !("prevId" in m));
      for (let i = 0; i < noPrev.length; i += 400) {
        const batch = fs.writeBatch(db);
        noPrev.slice(i, i + 400).forEach((m) => batch.update(m.ref, { prevId: prevOf(m) }));
        await batch.commit();
      }
      if (!legacy.length) return noPrev.length;
      let names = new Map();
      try { names = new Map((await this.listMembers()).map((p) => [p.id, p.name])); } catch {}
      for (let i = 0; i < legacy.length; i += 200) {
        const batch = fs.writeBatch(db);
        legacy.slice(i, i + 200).forEach((m) => {
          const sec = pickSecret(m);
          if (!sec.createdByName && m.createdBy) sec.createdByName = names.get(m.createdBy) || "";
          batch.set(fs.doc(db, "secrets", m.id), sec);
          const next = live[live.indexOf(m) + 1];
          const pubPatch = Object.fromEntries(SECRET_KEYS.map((k) => [k, fs.deleteField()]));
          Object.assign(pubPatch, {
            cancelled: false,
            revealBy: next ? next.id : null, // already-visible moves stay visible
            prevId: prevOf(m),
            photo: !!m.photo,
            ...(!m.createdAt && { createdAt: m.at }),
          });
          batch.update(m.ref, pubPatch);
        });
        await batch.commit();
      }
      return legacy.length + noPrev.length;
    },
  };
}

// ---------------------------------------------------------------- Demo
function demoStore() {
  const KEY = "tinsel-demo-v1";
  const PKEY = "tinsel-demo-photo-";
  const listeners = new Set();
  const load = () => {
    try {
      const d = JSON.parse(localStorage.getItem(KEY)) || { households: [], moves: [] };
      d.moves.forEach((m) => {
        m.at = new Date(m.at);
        if (m.createdAt) m.createdAt = new Date(m.createdAt);
        if (m.cancelledAt) m.cancelledAt = new Date(m.cancelledAt);
        if (!("cancelled" in m)) m.cancelled = false;
        if (!("revealBy" in m)) m.revealBy = null;
      });
      return d;
    } catch { return { households: [], moves: [] }; }
  };
  let data = load();
  const snapshot = () => ({
    households: [...data.households],
    moves: [...data.moves].sort((a, b) => a.at - b.at)
      .map((m) => ({ ...m, legacy: false, details: true, mine: m.createdBy === "demo-user" })),
  });
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
    const snap = snapshot();
    listeners.forEach((cb) => cb(snap));
  };
  const id = () => Math.random().toString(36).slice(2, 10);

  return {
    mode: "demo",
    uid: "demo-user",
    member: { name: "You" },
    isAdmin: true,
    async join() {},
    subscribe(cb) {
      listeners.add(cb);
      cb(snapshot());
      return () => listeners.delete(cb);
    },
    async addHousehold(h) {
      const hid = id();
      data.households.push({ ...h, id: hid, createdBy: "demo-user" });
      save();
      return hid;
    },
    async addMove(m) {
      const { photoData, ...rest } = withThieves(m);
      const mid = id();
      const { revealPrevId, selfReveal, prevId } = planReveal(data.moves, m.at);
      if (photoData) await this.setPhoto(mid, photoData);
      if (revealPrevId) data.moves = data.moves.map((x) => (x.id === revealPrevId ? { ...x, revealBy: mid } : x));
      data.moves.push({
        ...rest, photo: !!photoData, id: mid, createdBy: "demo-user", createdByName: "You", createdAt: new Date(),
        revealBy: selfReveal ? mid : null, cancelled: false, prevId,
      });
      save();
      return mid;
    },
    async withdrawMove(mid) {
      data.moves = data.moves.map((m) => (m.id === mid
        ? { ...m, cancelled: true, cancelledAt: new Date(), cancelledByName: "You" } : m));
      save();
    },
    async deleteMove(mid) {
      const live = data.moves.filter((m) => !m.cancelled && m.id !== mid).sort((a, b) => a.at - b.at);
      const gone = data.moves.find((m) => m.id === mid);
      const before = gone ? live.filter((x) => x.at <= gone.at).pop() : null;
      data.moves = data.moves.filter((m) => m.id !== mid).map((m) => {
        if (m.prevId === mid) m = { ...m, prevId: before ? before.id : null };
        if (m.revealBy !== mid) return m;
        const next = live.find((x) => x.at >= m.at && x.id !== m.id);
        return { ...m, revealBy: next ? next.id : null };
      });
      try { localStorage.removeItem(PKEY + mid); } catch {}
      save();
    },
    async setPhoto(mid, dataUrl) {
      try { localStorage.setItem(PKEY + mid, dataUrl); }
      catch { throw new Error("Demo storage is full — clear the demo data or use smaller photos."); }
    },
    async getPhoto(mid) {
      try { return localStorage.getItem(PKEY + mid); } catch { return null; }
    },
    async getPhotoInfo(mid) {
      const data = await this.getPhoto(mid);
      return data ? { data, createdBy: "demo-user" } : null;
    },
    async setPhotoFlag(mid, on) {
      await this.updateMove(mid, { photo: on });
    },
    async deletePhoto(mid) {
      try { localStorage.removeItem(PKEY + mid); } catch {}
    },
    async updateMove(mid, patch) {
      patch = withThieves({ ...patch });
      if (patch.cancelled === false) { patch.cancelledAt = undefined; patch.cancelledByName = undefined; }
      data.moves = data.moves.map((m) => (m.id === mid ? { ...m, ...patch } : m));
      save();
    },
    async bulkUpdateMoves(list) {
      const byId = new Map(list.map(({ id, patch }) => [id, withThieves({ ...patch })]));
      data.moves = data.moves.map((m) => (byId.has(m.id) ? { ...m, ...byId.get(m.id) } : m));
      save();
    },
    async updateHousehold(hid, patch) {
      data.households = data.households.map((h) => (h.id === hid ? { ...h, ...patch } : h));
      data.moves = data.moves.map((m) => m.householdId !== hid ? m : {
        ...m,
        ...("name" in patch && { householdName: patch.name }),
        ...("lat" in patch && { lat: patch.lat }),
        ...("lng" in patch && { lng: patch.lng }),
      });
      save();
    },
    async deleteHousehold(hid) {
      data.households = data.households.filter((h) => h.id !== hid);
      save();
    },
    async listMembers() {
      return [{ id: "demo-user", name: "You (demo)", joinedAt: new Date(), isAdmin: true }];
    },
    async deleteMember() {},
    async setAdmin() {},
    async migrateLegacy() { return 0; },
    loadSample() {
      const [lat0, lng0] = GAME.mapCenter || [39.8283, -98.5795];
      const yards = [
        ["The Hendersons", "12 Holly Ln", 0.0, 0.0],
        ["Garcia Family", "18 Holly Ln", 0.0009, 0.0016],
        ["The Parks", "7 Mistletoe Ct", -0.0012, 0.0021],
        ["Okafor House", "30 Evergreen Dr", 0.0018, -0.0011],
        ["The Millers", "4 Mistletoe Ct", -0.0016, -0.0008],
      ].map(([name, address, dl, dg]) => ({
        id: id(), name, address, lat: lat0 + dl, lng: lng0 + dg, createdBy: "demo-user",
      }));
      const now = Date.now(), H = 3600e3;
      // [yard, type, thieves (array = tags; string = an old free-text entry), hours ago, note, deleted?]
      const plan = [
        [0, "start", ["Neighborhood committee"], 170 * H, "Game on! 🎄"],
        [1, "steal", ["Maria G.", "Luis G."], 140 * H, "Grabbed at dusk, made it to the road."],
        [2, "steal", "Jun Park & Chidi O.", 101 * H, ""],
        [3, "steal", ["Chidi O."], 75 * H, "Sneaky 6 AM steal."],
        [1, "steal", ["Maria G."], 40 * H, "Back again!"],
        [2, "steal", ["Jun Park"], 30 * H, "", true],
        [4, "steal", ["Ella Miller", "Sam Miller", "Jun Park"], 9 * H, "Caught once, succeeded the next night."],
      ];
      const moves = plan.map(([y, type, who, ago, note, deleted]) => ({
        id: id(), type, note, at: new Date(now - ago),
        ...(Array.isArray(who) ? { thieves: who, thief: fmtNames(who) } : { thief: who }),
        householdId: yards[y].id, householdName: yards[y].name,
        lat: yards[y].lat, lng: yards[y].lng, createdBy: deleted ? "someone-else" : "demo-user",
        createdByName: deleted ? "Jun Park" : "You", createdAt: new Date(now - ago + 25 * 60e3),
        revealBy: null, cancelled: !!deleted,
        ...(deleted && { cancelledAt: new Date(now - ago + 40 * 60e3), cancelledByName: "Jun Park" }),
      }));
      const live = moves.filter((m) => !m.cancelled);
      live.forEach((m, i) => { m.revealBy = live[i + 1]?.id || null; m.prevId = live[i - 1]?.id || null; });
      data = { households: yards, moves };
      save();
    },
    reset() {
      try { Object.keys(localStorage).filter((k) => k.startsWith(PKEY)).forEach((k) => localStorage.removeItem(k)); } catch {}
      data = { households: [], moves: [] }; save();
    },
  };
}
