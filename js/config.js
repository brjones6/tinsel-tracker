// =====================================================================
//  Tinsel Tracker — settings
//  1. Paste your Firebase web-app config below (see README, step 1).
//     While apiKey still says "PASTE_...", the app runs in DEMO MODE
//     (data is saved only in your own browser).
//  2. Optionally set your neighborhood's map center.
// =====================================================================

export const firebaseConfig = {
  apiKey: "AIzaSyB6pRz6T0Bixb5cYEdQugXDBNaTraazEuI",
  authDomain: "tinsel-tracker.firebaseapp.com",
  projectId: "tinsel-tracker",
  storageBucket: "tinsel-tracker.firebasestorage.app",
  messagingSenderId: "879277692378",
  appId: "1:879277692378:web:517dc635fb301c2a6b1ce3"
};

export const GAME = {
  title: "Tinsel Tracker",
  cowName: "Tinsel",

  // Whoever has Tinsel at this moment wins. (-05:00 = US Eastern time.)
  // If you change this, also change GAME_END in firestore.rules.
  endsAt: "2026-12-26T09:00:00-05:00",

  // Your neighborhood's center [latitude, longitude] and zoom (15–17 is street level).
  // Leave as null and the map will zoom to the logged yards automatically.
  // Tip: right-click a spot in Google Maps to copy its coordinates.
  mapCenter: [38.059929, -78.687906],
  mapZoom: 16,
};
