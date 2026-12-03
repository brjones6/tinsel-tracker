# 🐄 Tinsel Tracker

A web app for the neighborhood **Tinsel the Highland Cow** game. It tracks every steal (who took Tinsel, where Tinsel went and when), keeps the full history and standings, counts down to the **Dec 26, 9:00 AM** deadline, and shows a map you can replay to watch Tinsel move from yard to yard over time.

- **Hosting:** GitHub Pages (free)
- **Database and sign-in:** Firebase Firestore + Anonymous Auth on the free **Spark** plan (no credit card)
- **Maps:** OpenStreetMap through Leaflet (free, no key)

---

## What's in the folder

```
index.html            the app page
css/styles.css        styling
js/config.js          ← YOU EDIT THIS: Firebase settings, game end time, map center
js/store.js           database code (Firebase, or demo mode)
js/app.js             app logic, map, history, standings
js/photos.js          photo shrinking + full-screen photo viewer
admin.html, js/admin.js, css/admin.css   the admin page
assets/rules-poster.jpg
firestore.rules       ← paste into Firebase (security rules)
.nojekyll             tells GitHub Pages to serve files as they are
```

**Try it first:** until you add Firebase settings, the app runs in **demo mode**. Data is saved only in your browser, and a "Load sample game" button fills it with sample data. To run it on your computer, open a terminal in this folder, run `python3 -m http.server 8000`, then go to http://localhost:8000. (The app won't run if you just double-click `index.html`.)

---

## Step 1 — Set up Firebase (about 10 minutes)

1. Go to **https://console.firebase.google.com** → **Create a project**. Name it something like `tinsel-tracker`. You can turn Google Analytics off. Stay on the free **Spark** plan.
2. **Register a web app.** On the project home page, click the **`</>` (Web)** icon. Give it a nickname and leave "Firebase Hosting" unchecked. Click **Register app**. Firebase shows a `firebaseConfig = { ... }` block. **Keep this page open**, because you'll need it in Step 2.
3. **Turn on Anonymous sign-in.** In the left menu go to **Build → Authentication → Get started → Sign-in method** tab → **Anonymous** → **Enable** → **Save**.
4. **Create the database.** Go to **Build → Firestore Database → Create database**. Pick a location close to you (for example `nam5 (United States)`). Choose **Start in production mode**. You can't change the location later, and any choice works fine.
5. **Add the security rules.** In Firestore, open the **Rules** tab. Delete what's there, paste in the full contents of `firestore.rules` from this folder, and click **Publish**.
6. **Set the neighborhood code.** This is the password neighbors type to join. In Firestore, open the **Data** tab → **+ Start collection**.
   - Collection ID: `config`
   - Document ID: `secret`
   - Add a field: name `code`, type **string**, value your code (for example `moo-2026`)
   - **Save**

   Nobody can read this code from the app. It's only used to check what people type in.

## Step 2 — Put your settings in `js/config.js`

Open `js/config.js` in any text editor and replace the placeholder `firebaseConfig` with the values from Step 1.2:

```js
export const firebaseConfig = {
  apiKey: "AIza....",
  authDomain: "tinsel-tracker-xxxx.firebaseapp.com",
  projectId: "tinsel-tracker-xxxx",
  storageBucket: "tinsel-tracker-xxxx.firebasestorage.app",
  messagingSenderId: "1234567890",
  appId: "1:1234567890:web:abc123...",
};
```

Optional: set `mapCenter` to your street's coordinates (for example `[38.9012, -77.2654]`) so the map opens on your neighborhood. In Google Maps, right-click a spot to copy its coordinates.

> **Is it safe to put the apiKey in a public GitHub repo?** Yes. A Firebase web API key only identifies your project, so it isn't a password. What protects your data is the security rules you published in Step 1.5. Only people who know the neighborhood code can read or write anything. The code itself never appears in your repo.

## Step 3 — Publish on GitHub Pages (about 5 minutes)

1. On **https://github.com**, click **+ → New repository**. Name it `tinsel-tracker`, set it to **Public** (required for free GitHub Pages), and click **Create repository**.
2. On the new repo's page, click **"uploading an existing file"**. Drag in **everything inside** the `tinsel-tracker` folder: `index.html`, `README.md`, `firestore.rules`, `.nojekyll`, and the `css`, `js` and `assets` folders. `index.html` has to end up at the top level of the repo, not inside a subfolder. Click **Commit changes**.
   - If `.nojekyll` gets left out (some computers hide files that start with a dot), the app will still work.
3. Go to the repo's **Settings → Pages**. Under **Build and deployment**, set **Source** to **Deploy from a branch**, **Branch** to `main`, and the folder to `/ (root)`. Click **Save**.
4. Wait a minute or two, then refresh the page. It will show your site address:
   **`https://YOUR-GITHUB-USERNAME.github.io/tinsel-tracker/`**

## Step 4 — Let Firebase accept sign-ins from your GitHub site

In the Firebase console go to **Authentication → Settings → Authorized domains → Add domain**, and enter:

```
YOUR-GITHUB-USERNAME.github.io
```

(Enter only the domain: no `https://` and no `/tinsel-tracker`.) If you skip this step, the Join button will fail with an "unauthorized domain" error.

## Step 5 — Join, and make yourself the admin

1. Open your site, enter your name and the neighborhood code, and tap **Let me in**.
2. At the bottom of the page you'll see **Player ID: `abc123...`**. Copy it.
3. In Firestore **Data**, click **+ Start collection**. Collection ID: `admins`, Document ID: *paste your Player ID*. Add any field (for example `name` = `Brendan`). **Save**.
4. Reload the site. The footer now says **(admin)**. Admins can delete any entry and can still log moves after the game ends, in case you need to fix something.

## Admin page

Admins see a **⚙️ Admin page** link at the bottom of the tracker. You can also open `https://YOUR-GITHUB-USERNAME.github.io/tinsel-tracker/admin.html` directly. Anyone who isn't an admin gets an "Admins only" message, and the database rules block them as well.

- **Steals:** add a steal for any yard and time, including ones in the past or after the deadline, with an optional photo. In the **Photo** column of the table, use **📷 Add** to attach a photo to any move, 🔄 to replace it, or ✕ (tap twice) to remove it. Photo changes save right away; you don't need to press Save. Every move appears in an editable table: change the type, yard, thief, time or note, then press **Save** on that row. Rows with unsaved changes are highlighted. To delete a row, tap 🗑 twice. Use the filter box to find a move by yard, thief or note.
- **Yards:** a map shows every yard. Drag a pin to move a yard, or click an empty spot to place a new one. You can also edit a yard's name, address and coordinates in the table. Renaming or moving a yard updates every steal that points to it. You can only delete a yard once no steals use it.
- **Players:** shows everyone who has joined. You can **Make admin**, **Remove admin**, or **Remove** a player. A removed player has to rejoin with the code.
- **Backup:** download the moves as a spreadsheet (.csv) or everything as a .json file.

If someone else saves while you're editing, a yellow notice appears. Your edits stay on screen until you save them or press **Show latest**.

## Step 6 — Share it

Send neighbors the link and the code, for example:

> 🐄 Track Tinsel here: https://yourname.github.io/tinsel-tracker/ — code: **moo-2026**. Log it when you steal him!

Each phone or browser joins once and is remembered after that.

---

## How it works

- **Log a steal** → choose the yard Tinsel is in now (or add a new yard: type the address and tap *Find address*, use *My location*, or tap the map), plus who stole him and when. The first entry should be **Starting yard**.
- **Add a photo (optional):** tap 📷 to take or choose a picture. The app shrinks it to about 100–400 KB before uploading, so photos fit on the free plan. Photos appear in the History list, on the map pins, at the top of the page for Tinsel's current yard, and in the replay. Tap any photo to see it full size.
- It warns you about rule problems, such as an **instant steal-back** or a time after the deadline.
- **Map:** numbered pins show each stop in order, the 🐄 pin shows where Tinsel is now, and the dashed arrows show the route. Use **⏮ / ⏭** to step backward and forward one move at a time; a card under the map shows that move's yard, thief, time, note and photo. Press **▶** to play the journey automatically. It picks up from wherever you stepped to, and starts over from the beginning if you're on the latest move. You can also drag the slider.
- **History:** every move, newest first, with how long each yard held Tinsel. You can delete your own entries to fix mistakes. Tap **📷 Add photo** on any move that doesn't have a photo yet to attach one, even if someone else logged it. The person who logged the move, the person who uploaded the photo, and admins also get **🔄 Replace photo** and **Remove photo**.
- **Standings:** total time each yard has held Tinsel, plus a leaderboard of top thieves.
- **After 9:00 AM on Dec 26** the app names the winner, and new entries are blocked by both the app and the database rules.

## Changes and upkeep

- **Edit the app:** on GitHub, open a file → pencil icon → edit → **Commit changes**. The site updates in about a minute.
- **New game next year:** update `endsAt` in `js/config.js` **and** the `gameEnd()` number in `firestore.rules`, then re-publish the rules. The number is milliseconds since 1970 in UTC; you can get it from an epoch converter such as epochconverter.com. To clear the old data, delete the `moves` and `households` collections in Firestore. Delete `members` too if everyone should rejoin with a new code, then change `config/secret`.
- **Change the code mid-game:** edit `config/secret` → `code`. People who already joined stay in.
- **Remove someone:** delete their document from `members`.
- **Cost:** Spark is free and has no billing attached. Its daily limits (about 50,000 reads and 20,000 writes per day) are far more than a neighborhood will use.

### About photo storage
Firebase's file storage service (Cloud Storage) now requires the paid Blaze plan. To keep you on the free plan, photos are shrunk on the phone and saved in Firestore, one document per photo in a `photos` collection. The free plan includes 1 GB of Firestore storage, enough for thousands of photos. Any player can add a photo to a move that doesn't have one yet. Only the uploader, the person who logged the move, or an admin can replace or remove it. Players can add photos until the deadline; admins can add them any time.

## Troubleshooting

| Problem | Fix |
|---|---|
| Still shows "Demo mode" on the live site | `js/config.js` on GitHub still has `PASTE_YOUR_API_KEY`. Upload your edited copy. |
| "That neighborhood code isn't right" | Check `config/secret` has a field named exactly `code` of type **string**, with no extra spaces. |
| Join fails with `auth/operation-not-allowed` | Anonymous sign-in isn't enabled (Step 1.3). |
| Join fails with `auth/unauthorized-domain` | Add your `github.io` domain (Step 4). |
| "Missing or insufficient permissions" | The rules from `firestore.rules` weren't published, or the game deadline has passed. |
| Photo won't upload ("Permission denied") | Publish the latest `firestore.rules`. Or someone else added a photo to that move a moment before you. |
| "Couldn't read that image" | Some computers can't open iPhone HEIC files. Use a JPG or PNG, or upload from the phone itself (phones convert automatically). |
| Site shows a 404 | Wait two minutes. Make sure `index.html` is at the top level of the repo and Pages is set to `main` / root. |
| *Find address* can't find the house | Drop the pin by tapping the map instead. Free address lookup is less precise for new streets. |

### Optional: Firebase Hosting instead of GitHub Pages
If you'd rather keep everything in Firebase: install Node.js, then run `npm i -g firebase-tools`, `firebase login`, and `firebase init hosting` in this folder (public directory: `.`, single-page app: No), followed by `firebase deploy`. Your site would be at `https://PROJECT-ID.web.app`, and that domain is already authorized for sign-in.
