// Data layer. Uses Firebase (Firestore + anonymous Auth) when configured,
// otherwise a local "demo" store kept in this browser's localStorage.
import { firebaseConfig, GAME } from "./config.js";
import { dedupe, fmtNames } from "./names.js";

// Moves carry `thieves` (array, one per person) plus the older `thief` text, kept in sync.
function withThieves(m) {
  if (!Array.isArray(m.thieves)) return m;
  const thieves = dedupe(m.thieves).slice(0, 10);
  return { ...m, thieves, thief: fmtNames(thieves) };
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

  const photoCache = new Map(); // moveId -> Promise<dataUrl|null>
  const toDate = (v) => (v && v.toDate ? v.toDate() : v ? new Date(v) : new Date());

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
      let households = [], moves = [], gotH = false, gotM = false;
      const emit = () => gotH && gotM && cb({ households, moves });
      const fail = (err) => cb(null, err);
      const u1 = fs.onSnapshot(fs.collection(db, "households"), (s) => {
        households = s.docs.map((d) => ({ id: d.id, ...d.data() }));
        gotH = true; emit();
      }, fail);
      const u2 = fs.onSnapshot(
        fs.query(fs.collection(db, "moves"), fs.orderBy("at")),
        (s) => {
          moves = s.docs.map((d) => {
            const x = d.data({ serverTimestamps: "estimate" });
            return { id: d.id, ...x, at: toDate(x.at), createdAt: x.createdAt ? toDate(x.createdAt) : null };
          });
          gotM = true; emit();
        }, fail);
      return () => { u1(); u2(); };
    },

    async addHousehold(h) {
      const ref = await fs.addDoc(fs.collection(db, "households"), {
        name: h.name, address: h.address, lat: h.lat, lng: h.lng,
        createdBy: uid, createdAt: fs.serverTimestamp(),
      });
      return ref.id;
    },

    // Returns the new move's id. If m.photoData (a compressed JPEG data URL) is given,
    // the photo is saved in photos/{moveId}.
    async addMove(m) {
      m = withThieves(m);
      const ref = await fs.addDoc(fs.collection(db, "moves"), {
        type: m.type, householdId: m.householdId, householdName: m.householdName,
        lat: m.lat, lng: m.lng, thief: m.thief, thieves: m.thieves, note: m.note,
        photo: !!m.photoData,
        at: fs.Timestamp.fromDate(m.at),
        createdBy: uid, createdByName: member?.name || "", createdAt: fs.serverTimestamp(),
      });
      if (m.photoData) await this.setPhoto(ref.id, m.photoData);
      return ref.id;
    },

    async deleteMove(id) {
      await fs.deleteDoc(fs.doc(db, "photos", id)).catch(() => {});
      photoCache.delete(id);
      await fs.deleteDoc(fs.doc(db, "moves", id));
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
      await fs.updateDoc(fs.doc(db, "moves", id), p);
    },

    // [{ id, patch }] — used for renaming/merging thieves and converting old entries
    async bulkUpdateMoves(list) {
      for (let i = 0; i < list.length; i += 400) {
        const batch = fs.writeBatch(db);
        list.slice(i, i + 400).forEach(({ id, patch }) => batch.update(fs.doc(db, "moves", id), withThieves({ ...patch })));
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
        const snap = await fs.getDocs(fs.query(fs.collection(db, "moves"), fs.where("householdId", "==", id)));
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
      d.moves.forEach((m) => { m.at = new Date(m.at); if (m.createdAt) m.createdAt = new Date(m.createdAt); });
      return d;
    } catch { return { households: [], moves: [] }; }
  };
  let data = load();
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
    const snap = { households: [...data.households], moves: [...data.moves].sort((a, b) => a.at - b.at) };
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
      cb({ households: [...data.households], moves: [...data.moves].sort((a, b) => a.at - b.at) });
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
      if (photoData) await this.setPhoto(mid, photoData);
      data.moves.push({ ...rest, photo: !!photoData, id: mid, createdBy: "demo-user", createdByName: "You", createdAt: new Date() });
      save();
      return mid;
    },
    async deleteMove(mid) {
      data.moves = data.moves.filter((m) => m.id !== mid);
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
      // [yard, type, thieves (array = tags; string = an old free-text entry), hours ago, note]
      const plan = [
        [0, "start", ["Neighborhood committee"], 170 * H, "Game on! 🎄"],
        [1, "steal", ["Maria G.", "Luis G."], 140 * H, "Grabbed at dusk, made it to the road."],
        [2, "steal", "Jun Park & Chidi O.", 101 * H, ""],
        [3, "steal", ["Chidi O."], 75 * H, "Sneaky 6 AM steal."],
        [1, "steal", ["Maria G."], 40 * H, "Back again!"],
        [4, "steal", ["Ella Miller", "Sam Miller", "Jun Park"], 9 * H, "Caught once, succeeded the next night."],
      ];
      data = {
        households: yards,
        moves: plan.map(([y, type, who, ago, note]) => ({
          id: id(), type, note, at: new Date(now - ago),
          ...(Array.isArray(who) ? { thieves: who, thief: fmtNames(who) } : { thief: who }),
          householdId: yards[y].id, householdName: yards[y].name,
          lat: yards[y].lat, lng: yards[y].lng, createdBy: "demo-user",
          createdByName: "You", createdAt: new Date(now - ago + 25 * 60e3),
        })),
      };
      save();
    },
    reset() {
      try { Object.keys(localStorage).filter((k) => k.startsWith(PKEY)).forEach((k) => localStorage.removeItem(k)); } catch {}
      data = { households: [], moves: [] }; save();
    },
  };
}
