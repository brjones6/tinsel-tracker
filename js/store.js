// Data layer. Uses Firebase (Firestore + anonymous Auth) when configured,
// otherwise a local "demo" store kept in this browser's localStorage.
import { firebaseConfig, GAME } from "./config.js";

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
            const x = d.data();
            return { id: d.id, ...x, at: toDate(x.at) };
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

    async addMove(m) {
      await fs.addDoc(fs.collection(db, "moves"), {
        type: m.type, householdId: m.householdId, householdName: m.householdName,
        lat: m.lat, lng: m.lng, thief: m.thief, note: m.note,
        at: fs.Timestamp.fromDate(m.at),
        createdBy: uid, createdAt: fs.serverTimestamp(),
      });
    },

    async deleteMove(id) {
      await fs.deleteDoc(fs.doc(db, "moves", id));
    },
  };
}

// ---------------------------------------------------------------- Demo
function demoStore() {
  const KEY = "tinsel-demo-v1";
  const listeners = new Set();
  const load = () => {
    try {
      const d = JSON.parse(localStorage.getItem(KEY)) || { households: [], moves: [] };
      d.moves.forEach((m) => (m.at = new Date(m.at)));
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
      data.moves.push({ ...m, id: id(), createdBy: "demo-user" });
      save();
    },
    async deleteMove(mid) {
      data.moves = data.moves.filter((m) => m.id !== mid);
      save();
    },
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
      const plan = [
        [0, "start", "Neighborhood committee", 170 * H, "Game on! 🎄"],
        [1, "steal", "Maria G.", 140 * H, "Grabbed at dusk, made it to the road."],
        [2, "steal", "Jun Park", 101 * H, ""],
        [3, "steal", "Chidi O.", 75 * H, "Sneaky 6 AM steal."],
        [1, "steal", "Maria G.", 40 * H, "Back again!"],
        [4, "steal", "The Miller kids", 9 * H, "Caught once, succeeded the next night."],
      ];
      data = {
        households: yards,
        moves: plan.map(([y, type, thief, ago, note]) => ({
          id: id(), type, thief, note, at: new Date(now - ago),
          householdId: yards[y].id, householdName: yards[y].name,
          lat: yards[y].lat, lng: yards[y].lng, createdBy: "demo-user",
        })),
      };
      save();
    },
    reset() { data = { households: [], moves: [] }; save(); },
  };
}
