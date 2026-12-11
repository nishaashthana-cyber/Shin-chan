# Chocobi Hop! — 2.5D Isometric Shin-chan Hopmon Arcade

**Live Game:** [https://hopmon-cloud.web.app](https://hopmon-cloud.web.app)

A retro-arcade 2.5D isometric Hopmon-style browser game built with **HTML5 Canvas**, **CSS**, and **vanilla JavaScript** (no React, external game engines, or paid APIs), connected to **Firebase Anonymous Authentication**, **Cloud Firestore**, and **Firebase Hosting** on the free Spark plan.

## Features & Theme

- **Shin-chan-Inspired Chibi Hero:** Stylized 2.5D chibi boy featuring thick curved black eyebrows, rosy cheeks, red t-shirt, yellow shorts, bouncy squash-and-stretch hop animations, and a dynamic ground shadow.
- **Chocobi & Action-Mask Warp Portal:** Collect glowing pink/green hexagonal **Chocobi** snack boxes scattered across the floating isometric platform and bring them back to the central **Action-Mask** warp portal to clear each stage.
- **Hazards & Escalating Difficulty:** Dodge patrolling grumpy green bell-pepper monsters, metallic crimson spike tiles, and floating platform edge voids. Higher stages introduce larger arenas, island cutouts, faster enemies, more spike tiles, and more Chocobi boxes—with BFS reachability checks ensuring every stage remains solvable.
- **Retro Web Audio Synthesizer:** Synthesized hop chirps, Chocobi chimes, portal deposit arpeggios, stage-clear fanfare, milestone alerts, and fall/hurt effects via the Web Audio API, plus a mute toggle.
- **Score Milestones & Medals:** Earn points for collecting Chocobi boxes (`+100`), depositing at the portal (`+150` each plus multi-box combo bonuses), and stage-clear time bonuses (`+15/sec`), unlocking medals from *Chocobi Scout* (`1,000`) up to *Kasukabe Legend* (`10,000`).

## Controls

### Laptop / Desktop
- **Arrow Keys** or **WASD** for isometric hopping:
  - `↑` / `W`: Hop Up-Right (`↗`)
  - `→` / `D`: Hop Down-Right (`↘`)
  - `↓` / `S`: Hop Down-Left (`↙`)
  - `←` / `A`: Hop Up-Left (`↖`)
- **Enter / Space**: Start game, advance to the next stage, or restart from Game Over.

### Mobile / Touch
- **Swipe Gestures:** Swipe anywhere on the game canvas in the visual direction you want to hop.
- **On-Screen Directional D-Pad:** Tap the `D-PAD` button in the top bar (automatically enabled on touch/coarse-pointer devices) for a responsive isometric diamond pad without page scrolling.

## Cloud Architecture (Firebase Spark Plan)

```text
├── public/
│   ├── index.html          # Arcade HUD, CLOUD/OFFLINE status, canvas stage, D-pad & global Top 10 panel
│   ├── style.css           # Neon arcade styling, CRT scanline overlay & zero-scroll mobile layout
│   └── game.js             # Isometric engine, 2.5D sprites, Web Audio synth, Firebase Auth & Firestore sync
├── firebase.json           # Firestore rules & indexes configuration
├── .firebaserc             # Default Firebase project alias (hopmon-cloud)
├── firestore.rules         # Strict UID-scoped Cloud Firestore security rules
├── firestore.indexes.json  # Firestore indexes config
└── server.js               # Zero-dependency Node static development server
```

### How Firebase Integration Works
1. **Firebase Anonymous Authentication:** On startup, `CloudLeaderboardService` in `public/game.js` dynamically loads the Firebase v11 JavaScript SDK and signs each player in anonymously (`signInAnonymously`) so they receive a persistent unique `uid`.
2. **Cloud Firestore `leaderboard` Collection:** Each player's best run is stored in `leaderboard/{uid}` with fields:
   - `playerName` (string, 1–16 chars)
   - `bestScore` (integer)
   - `updatedAt` (Firestore `serverTimestamp()`)
3. **Transaction-Safe Personal Best Updates:** At Game Over, scores are written inside `runTransaction(...)` **only** when the new score strictly exceeds the existing `bestScore` in Firestore, preventing accidental overwrites with lower scores. Old `localStorage` scores are never auto-migrated.
4. **Real-Time Global Top 10:** A single `onSnapshot` listener on `query(collection(db, 'leaderboard'), orderBy('bestScore', 'desc'), limit(10))` keeps the global leaderboard updated in real time without polling.
5. **Offline Fallback & Status Indicator:** The HUD and leaderboard panel show **`CLOUD`** when connected and **`OFFLINE`** when disconnected or unreachable. Gameplay, sound effects, nickname preferences, and local offline personal-best fallback continue uninterrupted offline (`LocalPrefsStore` in `public/game.js`).
6. **Security Rules (`firestore.rules`):** Authenticated players can read the `leaderboard` collection and can only `create` or `update` their own `leaderboard/{uid}` document. Rules enforce exact field keys (`playerName`, `bestScore`, `updatedAt`), valid types/ranges, strictly increasing `bestScore` on updates, `updatedAt == request.time`, and deny all deletions and unauthorized paths.

## Running Locally & Deploying to Firebase

Start the local dev server:

```bash
node server.js
```

Then open [http://127.0.0.1:4173](http://127.0.0.1:4173) in your browser.

Deploy Firestore security rules (project `hopmon-cloud`):

```bash
firebase deploy --only firestore:rules --project hopmon-cloud
```

Deploy the web app (`public/`) to Firebase Hosting:

```bash
firebase deploy --only hosting --project hopmon-cloud
```

Live Hosting URL: [https://hopmon-cloud.web.app](https://hopmon-cloud.web.app)
