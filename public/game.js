(() => {
  'use strict';

  /* =========================================================================
   * 1. STORAGE, FIREBASE AUTH & REAL-TIME CLOUD LEADERBOARD SERVICE
   * ========================================================================= */
  const STORAGE_KEYS = {
    NICKNAME: 'chocobi_hop_v1_nickname',
    OFFLINE_BEST: 'chocobi_hop_v1_best',
    MUTED: 'chocobi_hop_v1_muted',
    DPAD: 'chocobi_hop_v1_dpad',
    THEME: 'chocobi_hop_v1_theme',
  };

  const FIREBASE_CONFIG = {
    projectId: 'hopmon-cloud',
    appId: '1:548800645739:web:c252c1f6cbf2f50575ff2e',
    storageBucket: 'hopmon-cloud.firebasestorage.app',
    apiKey: 'AIzaSyCFDcwOBjl7rpRMMedd7GZKhYRwzozwrns',
    authDomain: 'hopmon-cloud.firebaseapp.com',
    messagingSenderId: '548800645739',
  };

  const FIREBASE_SDK_BASE = 'https://www.gstatic.com/firebasejs/11.6.0';

  const MILESTONES = [
    { id: 'bronze', name: 'Chocobi Scout', icon: '🥉', score: 1000 },
    { id: 'silver', name: 'Buriburi Dasher', icon: '🥈', score: 3000 },
    { id: 'gold', name: 'Action-Mask Cadet', icon: '🥇', score: 6000 },
    { id: 'crown', name: 'Kasukabe Legend', icon: '👑', score: 10000 },
  ];

  function getMedalForScore(score) {
    let earned = null;
    for (const m of MILESTONES) {
      if (score >= m.score) earned = m;
    }
    return earned;
  }

  /**
   * LocalPrefsStore keeps only local UI preferences (nickname, mute, D-pad)
   * and an offline-only personal best fallback. Old local scores are NEVER
   * auto-migrated to Firestore.
   */
  const LocalPrefsStore = {
    getNickname() {
      try {
        const saved = localStorage.getItem(STORAGE_KEYS.NICKNAME);
        return saved && saved.trim() ? saved.trim().slice(0, 12).toUpperCase() : 'SHINCHAN';
      } catch {
        return 'SHINCHAN';
      }
    },

    setNickname(name) {
      const clean = (name || 'SHINCHAN').trim().slice(0, 12).toUpperCase() || 'SHINCHAN';
      try {
        localStorage.setItem(STORAGE_KEYS.NICKNAME, clean);
      } catch {
        // Ignore storage quota errors
      }
      return clean;
    },

    getOfflineBest() {
      try {
        const val = Number(localStorage.getItem(STORAGE_KEYS.OFFLINE_BEST) || '0');
        return Number.isFinite(val) && val > 0 ? val : 0;
      } catch {
        return 0;
      }
    },

    updateOfflineBest(score) {
      const prev = this.getOfflineBest();
      if (score > prev) {
        try {
          localStorage.setItem(STORAGE_KEYS.OFFLINE_BEST, String(Math.floor(score)));
        } catch {
          // Ignore storage quota errors
        }
        return { isNewBest: true, best: Math.floor(score) };
      }
      return { isNewBest: false, best: prev };
    },

    getFlag(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        if (v === null) return fallback;
        return v === 'true';
      } catch {
        return fallback;
      }
    },

    setFlag(key, value) {
      try {
        localStorage.setItem(key, String(Boolean(value)));
      } catch {
        // Ignore
      }
    },

    getTheme() {
      try {
        const t = localStorage.getItem(STORAGE_KEYS.THEME);
        return t === 'day' ? 'day' : 'night';
      } catch {
        return 'night';
      }
    },

    setTheme(theme) {
      const clean = theme === 'day' ? 'day' : 'night';
      try {
        localStorage.setItem(STORAGE_KEYS.THEME, clean);
      } catch {
        // Ignore
      }
      return clean;
    },
  };

  /**
   * CloudLeaderboardService manages Firebase Anonymous Auth and a single
   * real-time Cloud Firestore listener on the `leaderboard` collection.
   */
  class CloudLeaderboardService {
    constructor(onUpdate) {
      this.onUpdate = onUpdate;
      this.status = 'OFFLINE'; // 'CLOUD' | 'OFFLINE'
      this.uid = null;
      this.cloudBest = 0;
      this.topEntries = [];
      this.db = null;
      this.auth = null;
      this.fsApi = null;
      this.unsubscribe = null;
      this.initializing = false;
      this.initialized = false;
    }

    getPersonalBest() {
      return this.status === 'CLOUD' ? this.cloudBest : LocalPrefsStore.getOfflineBest();
    }

    async init() {
      if (this.initialized || this.initializing) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.setOffline('Browser is offline.');
        return;
      }

      this.initializing = true;
      try {
        const [appMod, authMod, fsMod] = await Promise.all([
          import(`${FIREBASE_SDK_BASE}/firebase-app.js`),
          import(`${FIREBASE_SDK_BASE}/firebase-auth.js`),
          import(`${FIREBASE_SDK_BASE}/firebase-firestore.js`),
        ]);

        const app =
          appMod.getApps().length > 0 ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
        this.auth = authMod.getAuth(app);
        this.db = fsMod.getFirestore(app);
        this.fsApi = fsMod;

        await new Promise((resolve, reject) => {
          let settled = false;
          authMod.onAuthStateChanged(
            this.auth,
            async (user) => {
              if (user) {
                this.uid = user.uid;
                if (!settled) {
                  settled = true;
                  resolve(user);
                }
              } else {
                try {
                  await authMod.signInAnonymously(this.auth);
                } catch (err) {
                  if (!settled) {
                    settled = true;
                    reject(err);
                  }
                }
              }
            },
            (err) => {
              if (!settled) {
                settled = true;
                reject(err);
              }
            }
          );
        });

        await this.loadOwnCloudBest();
        this.subscribeLeaderboard();
        this.initialized = true;
      } catch (err) {
        console.warn('[CloudLeaderboard] Falling back to offline mode:', err?.message || err);
        this.setOffline();
      } finally {
        this.initializing = false;
      }
    }

    setOffline() {
      this.status = 'OFFLINE';
      this.onUpdate();
    }

    async loadOwnCloudBest() {
      if (!this.db || !this.uid || !this.fsApi) return;
      const { doc, getDoc } = this.fsApi;
      const snap = await getDoc(doc(this.db, 'leaderboard', this.uid));
      if (snap.exists()) {
        const val = Number(snap.data().bestScore || 0);
        if (Number.isFinite(val) && val > this.cloudBest) {
          this.cloudBest = val;
        }
      }
    }

    subscribeLeaderboard() {
      if (!this.db || !this.fsApi || this.unsubscribe) return;
      const { collection, query, orderBy, limit, onSnapshot } = this.fsApi;

      const q = query(
        collection(this.db, 'leaderboard'),
        orderBy('bestScore', 'desc'),
        limit(10)
      );

      this.unsubscribe = onSnapshot(
        q,
        (snapshot) => {
          const rows = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data() || {};
            const bestScore = Number(data.bestScore || 0);
            rows.push({
              uid: docSnap.id,
              playerName: typeof data.playerName === 'string' ? data.playerName : 'PLAYER',
              bestScore,
              updatedAt: data.updatedAt || null,
            });
            if (docSnap.id === this.uid && bestScore > this.cloudBest) {
              this.cloudBest = bestScore;
            }
          });
          this.topEntries = rows;
          this.status = typeof navigator !== 'undefined' && navigator.onLine === false ? 'OFFLINE' : 'CLOUD';
          this.onUpdate();
        },
        (err) => {
          console.warn('[CloudLeaderboard] Snapshot error:', err?.message || err);
          if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
          }
          this.setOffline();
        }
      );
    }

    async recordRun({ nickname, score }) {
      const cleanName = LocalPrefsStore.setNickname(nickname);
      const cleanScore = Math.max(0, Math.floor(Number(score) || 0));

      // Keep offline fallback updated locally without migrating old scores to cloud
      const localRes = LocalPrefsStore.updateOfflineBest(cleanScore);

      if (this.status !== 'CLOUD' || !this.db || !this.uid || !this.fsApi || cleanScore <= 0) {
        return {
          isNewBest: localRes.isNewBest,
          personalBest: this.status === 'CLOUD' ? this.cloudBest : localRes.best,
          syncedToCloud: false,
        };
      }

      if (cleanScore <= this.cloudBest) {
        return {
          isNewBest: false,
          personalBest: this.cloudBest,
          syncedToCloud: false,
        };
      }

      try {
        const { doc, runTransaction, serverTimestamp } = this.fsApi;
        const userDocRef = doc(this.db, 'leaderboard', this.uid);

        const wrote = await runTransaction(this.db, async (tx) => {
          const snap = await tx.get(userDocRef);
          const currentBest =
            snap.exists() && typeof snap.data().bestScore === 'number'
              ? snap.data().bestScore
              : 0;

          if (!snap.exists() || cleanScore > currentBest) {
            tx.set(userDocRef, {
              playerName: cleanName,
              bestScore: cleanScore,
              updatedAt: serverTimestamp(),
            });
            return true;
          }
          return false;
        });

        if (wrote) {
          this.cloudBest = cleanScore;
          this.onUpdate();
        }

        return {
          isNewBest: wrote,
          personalBest: this.cloudBest,
          syncedToCloud: wrote,
        };
      } catch (err) {
        console.warn('[CloudLeaderboard] Transaction failed, keeping local play:', err?.message || err);
        this.setOffline();
        return {
          isNewBest: localRes.isNewBest,
          personalBest: localRes.best,
          syncedToCloud: false,
        };
      }
    }
  }

  /* =========================================================================
   * 2. WEB AUDIO API RETRO SYNTHESIZER
   * ========================================================================= */
  class RetroAudio {
    constructor() {
      this.ctx = null;
      this.muted = LocalPrefsStore.getFlag(STORAGE_KEYS.MUTED, false);
    }

    ensureContext() {
      if (this.muted) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    setMuted(muted) {
      this.muted = Boolean(muted);
      LocalPrefsStore.setFlag(STORAGE_KEYS.MUTED, this.muted);
    }

    playTone({ type = 'square', freqStart = 440, freqEnd = 440, duration = 0.1, gain = 0.12, delay = 0 }) {
      const ctx = this.ensureContext();
      if (!ctx) return;

      const t0 = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();

      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, t0);
      if (freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), t0 + duration);
      }

      amp.gain.setValueAtTime(0.0001, t0);
      amp.gain.linearRampToValueAtTime(gain, t0 + 0.01);
      amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.02);
    }

    playHop() {
      this.playTone({ type: 'triangle', freqStart: 270, freqEnd: 540, duration: 0.095, gain: 0.13 });
    }

    playPickup() {
      this.playTone({ type: 'square', freqStart: 660, freqEnd: 740, duration: 0.07, gain: 0.08, delay: 0 });
      this.playTone({ type: 'square', freqStart: 880, freqEnd: 1046, duration: 0.1, gain: 0.09, delay: 0.065 });
      this.playTone({ type: 'triangle', freqStart: 1318, freqEnd: 1568, duration: 0.11, gain: 0.09, delay: 0.13 });
    }

    playDeposit(count) {
      const steps = Math.min(4, Math.max(1, count));
      const notes = [523.25, 659.25, 783.99, 1046.5];
      for (let i = 0; i < steps; i++) {
        this.playTone({
          type: 'triangle',
          freqStart: notes[i],
          freqEnd: notes[i] * 1.12,
          duration: 0.11,
          gain: 0.14,
          delay: i * 0.055,
        });
      }
    }

    playStageClear() {
      const melody = [
        [523.25, 0.1, 0],
        [659.25, 0.1, 0.1],
        [783.99, 0.1, 0.2],
        [1046.5, 0.18, 0.3],
        [783.99, 0.09, 0.48],
        [1046.5, 0.32, 0.58],
      ];
      for (const [freq, dur, delay] of melody) {
        this.playTone({ type: 'square', freqStart: freq, freqEnd: freq, duration: dur, gain: 0.08, delay });
        this.playTone({ type: 'triangle', freqStart: freq * 0.5, freqEnd: freq * 0.5, duration: dur, gain: 0.08, delay });
      }
    }

    playHurt() {
      this.playTone({ type: 'sawtooth', freqStart: 320, freqEnd: 95, duration: 0.24, gain: 0.13 });
      this.playTone({ type: 'square', freqStart: 220, freqEnd: 70, duration: 0.22, gain: 0.09, delay: 0.04 });
    }

    playFall() {
      this.playTone({ type: 'sine', freqStart: 560, freqEnd: 110, duration: 0.38, gain: 0.14 });
    }

    playMilestone() {
      this.playTone({ type: 'triangle', freqStart: 880, freqEnd: 880, duration: 0.08, gain: 0.11, delay: 0 });
      this.playTone({ type: 'triangle', freqStart: 1174, freqEnd: 1174, duration: 0.14, gain: 0.12, delay: 0.08 });
    }
  }

  /* =========================================================================
   * 3. CONSTANTS, TILE TYPES & STAGE GENERATOR
   * ========================================================================= */
  const TILE = {
    EMPTY: 0,
    NORMAL: 1,
    PORTAL: 2,
    SPIKE: 3,
  };

  const DIRS = {
    NE: { dr: -1, dc: 0, label: 'NE' },
    SE: { dr: 0, dc: 1, label: 'SE' },
    SW: { dr: 1, dc: 0, label: 'SW' },
    NW: { dr: 0, dc: -1, label: 'NW' },
  };
  const DIR_LIST = [DIRS.NE, DIRS.SE, DIRS.SW, DIRS.NW];

  const STAGE_PALETTES = [
    { aTop: '#4c6ef5', bTop: '#3b5bdb', left: '#2b3f9e', right: '#212f7a', glow: '#2cf5ff' },
    { aTop: '#d63384', bTop: '#b8256f', left: '#7d184d', right: '#591038', glow: '#ff6ec7' },
    { aTop: '#12b886', bTop: '#0ca678', left: '#087f5b', right: '#065f44', glow: '#3dff8b' },
    { aTop: '#f59f00', bTop: '#e67700', left: '#a65300', right: '#7d3e00', glow: '#ffd43b' },
  ];

  function createBaseGrid(stage) {
    let size = 7;
    if (stage >= 3 && stage <= 4) size = 8;
    if (stage >= 5) size = 9;

    const grid = Array.from({ length: size }, () => Array(size).fill(TILE.NORMAL));
    const mid = Math.floor(size / 2);

    // Add floating island cutouts starting at Stage 2 so platform edges create Hopmon excitement
    if (stage === 2) {
      grid[0][0] = TILE.EMPTY;
      grid[0][size - 1] = TILE.EMPTY;
      grid[size - 1][0] = TILE.EMPTY;
      grid[size - 1][size - 1] = TILE.EMPTY;
    } else if (stage === 3) {
      // Chamfered corners + 2 inner voids
      const corners = [
        [0, 0], [0, 1], [1, 0],
        [0, size - 1], [0, size - 2], [1, size - 1],
        [size - 1, 0], [size - 2, 0], [size - 1, 1],
        [size - 1, size - 1], [size - 2, size - 1], [size - 1, size - 2],
      ];
      for (const [r, c] of corners) grid[r][c] = TILE.EMPTY;
    } else if (stage >= 4) {
      const pattern = stage % 3;
      if (pattern === 1) {
        // Cross-island with corner notches
        for (const [r, c] of [
          [0, 0], [0, size - 1], [size - 1, 0], [size - 1, size - 1],
          [1, 1], [1, size - 2], [size - 2, 1], [size - 2, size - 2],
        ]) {
          grid[r][c] = TILE.EMPTY;
        }
      } else if (pattern === 2) {
        // Diamond-ish island
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) {
            const dist = Math.abs(r - mid) + Math.abs(c - mid);
            if (dist > size - 2) grid[r][c] = TILE.EMPTY;
          }
        }
      } else {
        // Arcade arena with 4 symmetric moat holes
        for (const [r, c] of [
          [0, 0], [0, size - 1], [size - 1, 0], [size - 1, size - 1],
          [mid - 2, mid - 2], [mid - 2, mid + 2], [mid + 2, mid - 2], [mid + 2, mid + 2],
        ]) {
          if (r >= 0 && r < size && c >= 0 && c < size) grid[r][c] = TILE.EMPTY;
        }
      }
    }

    grid[mid][mid] = TILE.PORTAL;
    return { rows: size, cols: size, grid, portal: { r: mid, c: mid } };
  }

  function getSafeReachableTiles(grid, rows, cols, start) {
    const visited = Array.from({ length: rows }, () => Array(cols).fill(false));
    const queue = [start];
    visited[start.r][start.c] = true;
    const result = [];

    while (queue.length > 0) {
      const cur = queue.shift();
      result.push(cur);
      for (const d of DIR_LIST) {
        const nr = cur.r + d.dr;
        const nc = cur.c + d.dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        if (visited[nr][nc]) continue;
        const t = grid[nr][nc];
        if (t === TILE.NORMAL || t === TILE.PORTAL) {
          visited[nr][nc] = true;
          queue.push({ r: nr, c: nc });
        }
      }
    }
    return result;
  }

  function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function buildStage(stage) {
    const { rows, cols, grid, portal } = createBaseGrid(stage);

    // 1. Place spike tiles (never adjacent-blocking all exits from portal)
    const targetSpikes = stage === 1 ? 0 : Math.min(9, stage + 1);
    const spikeCandidates = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (grid[r][c] !== TILE.NORMAL) continue;
        const dist = Math.abs(r - portal.r) + Math.abs(c - portal.c);
        if (dist >= 2) spikeCandidates.push({ r, c });
      }
    }
    shuffleArray(spikeCandidates);

    let placedSpikes = 0;
    const baseReachableCount = getSafeReachableTiles(grid, rows, cols, portal).length;

    for (const cand of spikeCandidates) {
      if (placedSpikes >= targetSpikes) break;
      grid[cand.r][cand.c] = TILE.SPIKE;
      // Ensure we don't partition reachable safe tiles!
      const newReachable = getSafeReachableTiles(grid, rows, cols, portal);
      if (newReachable.length < baseReachableCount - placedSpikes - 1) {
        grid[cand.r][cand.c] = TILE.NORMAL; // Revert if it cut off part of the island
      } else {
        placedSpikes++;
      }
    }

    // 2. Gather guaranteed reachable normal tiles for Chocobi boxes and enemies
    const safeTiles = getSafeReachableTiles(grid, rows, cols, portal).filter(
      (t) => !(t.r === portal.r && t.c === portal.c)
    );
    shuffleArray(safeTiles);

    const chocobiCount = Math.min(safeTiles.length - 2, 4 + stage * 1 + (stage >= 3 ? 1 : 0));
    const chocobis = [];
    for (let i = 0; i < Math.max(4, chocobiCount); i++) {
      const pos = safeTiles[i];
      chocobis.push({
        id: i,
        r: pos.r,
        c: pos.c,
        phase: Math.random() * Math.PI * 2,
      });
    }

    // 3. Place patrolling green bell-pepper monsters away from the portal
    const enemyCount = stage === 1 ? 1 : Math.min(6, 1 + Math.floor(stage * 0.8));
    const enemyCandidates = safeTiles.filter(
      (t) => Math.abs(t.r - portal.r) + Math.abs(t.c - portal.c) >= 3
    );
    shuffleArray(enemyCandidates);

    const enemyInterval = Math.max(0.28, 0.8 - (stage - 1) * 0.065);
    const enemies = [];
    for (let i = 0; i < Math.min(enemyCount, enemyCandidates.length); i++) {
      const pos = enemyCandidates[i];
      enemies.push({
        r: pos.r,
        c: pos.c,
        fromR: pos.r,
        fromC: pos.c,
        toR: pos.r,
        toC: pos.c,
        moving: false,
        moveT: 0,
        hopZ: 0,
        lastDirIdx: i % 4,
        waitTimer: 0.35 + i * 0.18,
        interval: enemyInterval,
      });
    }

    const palette = STAGE_PALETTES[(stage - 1) % STAGE_PALETTES.length];
    const timeLimit = 45 + chocobis.length * 4;

    return {
      stage,
      rows,
      cols,
      grid,
      portal,
      chocobis,
      totalChocobi: chocobis.length,
      enemies,
      palette,
      timeLimit,
    };
  }

  /* =========================================================================
   * 4. PARTICLES & POPUPS
   * ========================================================================= */
  class EffectsSystem {
    constructor() {
      this.particles = [];
      this.popups = [];
    }

    clear() {
      this.particles.length = 0;
      this.popups.length = 0;
    }

    spawnBurst(x, y, colors, count = 14, speed = 110) {
      for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
        const mag = speed * (0.45 + Math.random() * 0.75);
        this.particles.push({
          x,
          y,
          vx: Math.cos(angle) * mag,
          vy: Math.sin(angle) * mag - 40,
          gravity: 260,
          size: 2.5 + Math.random() * 3.5,
          color: colors[i % colors.length],
          shape: 'circle',
          rot: 0,
          rotSpeed: 0,
          life: 0.45 + Math.random() * 0.35,
          maxLife: 0.8,
        });
      }
    }

    spawnCelebration(width, height) {
      const palette = ['#ffd43b', '#ff4fa3', '#2cf5ff', '#3dff8b', '#ffffff', '#ff922b'];
      const origins = [
        [width * 0.28, height * 0.36],
        [width * 0.72, height * 0.36],
        [width * 0.5, height * 0.25],
      ];
      for (const [ox, oy] of origins) {
        const count = 26;
        for (let i = 0; i < count; i++) {
          const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
          const speed = 90 + Math.random() * 190;
          const life = 1.2 + Math.random() * 0.9;
          this.particles.push({
            x: ox,
            y: oy,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed - 85,
            gravity: 190,
            size: 4 + Math.random() * 4,
            color: palette[(i + Math.floor(Math.random() * palette.length)) % palette.length],
            shape: i % 3 === 0 ? 'star' : 'confetti',
            rot: Math.random() * Math.PI * 2,
            rotSpeed: (Math.random() - 0.5) * 10,
            life,
            maxLife: life,
          });
        }
      }
    }

    spawnDust(x, y) {
      this.spawnBurst(x, y, ['#ffffff', '#a5f3fc', '#ffd43b'], 6, 48);
    }

    spawnPopup(x, y, text, color = '#ffd43b') {
      this.popups.push({
        x,
        y,
        text,
        color,
        life: 0.95,
        maxLife: 0.95,
      });
    }

    update(dt) {
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const p = this.particles[i];
        p.life -= dt;
        if (p.life <= 0) {
          this.particles.splice(i, 1);
          continue;
        }
        p.vy += p.gravity * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.rotSpeed) p.rot += p.rotSpeed * dt;
      }

      for (let i = this.popups.length - 1; i >= 0; i--) {
        const pop = this.popups[i];
        pop.life -= dt;
        if (pop.life <= 0) {
          this.popups.splice(i, 1);
          continue;
        }
        pop.y -= 36 * dt;
      }
    }

    draw(ctx) {
      for (const p of this.particles) {
        const alpha = Math.max(0, Math.min(1, p.life / (p.maxLife * 0.45)));
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.translate(p.x, p.y);
        if (p.rot) ctx.rotate(p.rot);

        if (p.shape === 'confetti') {
          ctx.fillRect(-p.size * 0.7, -p.size * 0.35, p.size * 1.4, p.size * 0.7);
        } else if (p.shape === 'star') {
          const r = p.size * 0.95;
          ctx.beginPath();
          ctx.moveTo(0, -r);
          ctx.lineTo(r * 0.35, -r * 0.35);
          ctx.lineTo(r, 0);
          ctx.lineTo(r * 0.35, r * 0.35);
          ctx.lineTo(0, r);
          ctx.lineTo(-r * 0.35, r * 0.35);
          ctx.lineTo(-r, 0);
          ctx.lineTo(-r * 0.35, -r * 0.35);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, p.size, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      for (const pop of this.popups) {
        const alpha = Math.min(1, pop.life / 0.4);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.font = '900 15px "Courier New", Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#090b1a';
        ctx.strokeText(pop.text, pop.x, pop.y);
        ctx.fillStyle = pop.color;
        ctx.fillText(pop.text, pop.x, pop.y);
        ctx.restore();
      }
    }
  }

  /* =========================================================================
   * 5. ISOMETRIC PROJECTION & 2.5D VECTOR ART RENDERERS
   * ========================================================================= */
  function createStarfield(count = 65) {
    const stars = [];
    for (let i = 0; i < count; i++) {
      stars.push({
        x: Math.random(),
        y: Math.random(),
        r: 0.8 + Math.random() * 1.8,
        phase: Math.random() * Math.PI * 2,
        speed: 1.2 + Math.random() * 2.2,
      });
    }
    return stars;
  }

  function drawBackground(ctx, width, height, time, stars, theme = 'night') {
    if (theme === 'day') {
      // Sunny Kasukabe daytime sky gradient
      const grad = ctx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, '#4bbcf5');
      grad.addColorStop(0.58, '#a6e4ff');
      grad.addColorStop(1, '#fff3c4');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Glowing golden sun
      const sunX = width * 0.84;
      const sunY = height * 0.16;
      const sunGlow = ctx.createRadialGradient(sunX, sunY, 8, sunX, sunY, 54);
      sunGlow.addColorStop(0, '#fff9db');
      sunGlow.addColorStop(0.45, '#ffd43b');
      sunGlow.addColorStop(1, 'rgba(255, 212, 59, 0)');
      ctx.fillStyle = sunGlow;
      ctx.beginPath();
      ctx.arc(sunX, sunY, 54, 0, Math.PI * 2);
      ctx.fill();

      // Gentle drifting cartoon clouds
      const clouds = [
        { baseX: 0.14, y: 0.18, s: 1.0, speed: 7 },
        { baseX: 0.48, y: 0.13, s: 0.85, speed: 5 },
        { baseX: 0.72, y: 0.28, s: 1.1, speed: 6 },
      ];
      ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
      for (const cl of clouds) {
        const cx = ((cl.baseX * width + time * cl.speed) % (width + 160)) - 80;
        const cy = cl.y * height;
        const s = cl.s;
        ctx.beginPath();
        ctx.arc(cx, cy, 18 * s, 0, Math.PI * 2);
        ctx.arc(cx + 18 * s, cy - 6 * s, 22 * s, 0, Math.PI * 2);
        ctx.arc(cx + 38 * s, cy, 16 * s, 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft sunlit horizon grid
      ctx.save();
      ctx.strokeStyle = 'rgba(11, 111, 164, 0.12)';
      ctx.lineWidth = 1;
      const horizonY = height * 0.72;
      for (let i = 0; i < 6; i++) {
        const y = horizonY + Math.pow(i / 5, 1.7) * (height - horizonY);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      for (let i = -6; i <= 6; i++) {
        ctx.beginPath();
        ctx.moveTo(width * 0.5 + i * 32, horizonY);
        ctx.lineTo(width * 0.5 + i * 160, height);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    // Deep arcade cosmic night gradient
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, '#0a0d22');
    grad.addColorStop(0.55, '#141942');
    grad.addColorStop(1, '#1d1238');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Subtle synthwave horizon grid lines in lower third
    ctx.save();
    ctx.strokeStyle = 'rgba(44, 245, 255, 0.08)';
    ctx.lineWidth = 1;
    const horizonY = height * 0.72;
    for (let i = 0; i < 6; i++) {
      const y = horizonY + Math.pow(i / 5, 1.7) * (height - horizonY);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    for (let i = -6; i <= 6; i++) {
      ctx.beginPath();
      ctx.moveTo(width * 0.5 + i * 32, horizonY);
      ctx.lineTo(width * 0.5 + i * 160, height);
      ctx.stroke();
    }
    ctx.restore();

    // Twinkling starfield
    for (const s of stars) {
      const alpha = 0.25 + 0.65 * (0.5 + 0.5 * Math.sin(time * s.speed + s.phase));
      ctx.fillStyle = `rgba(220, 238, 255, ${alpha.toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(s.x * width, s.y * height * 0.8, s.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawIsoTile(ctx, cx, cy, tileW, tileH, depth, topColor, leftColor, rightColor, options = {}) {
    const hw = tileW * 0.5;
    const hh = tileH * 0.5;

    // Left extruded wall
    ctx.fillStyle = leftColor;
    ctx.beginPath();
    ctx.moveTo(cx - hw, cy);
    ctx.lineTo(cx, cy + hh);
    ctx.lineTo(cx, cy + hh + depth);
    ctx.lineTo(cx - hw, cy + depth);
    ctx.closePath();
    ctx.fill();

    // Right extruded wall
    ctx.fillStyle = rightColor;
    ctx.beginPath();
    ctx.moveTo(cx + hw, cy);
    ctx.lineTo(cx, cy + hh);
    ctx.lineTo(cx, cy + hh + depth);
    ctx.lineTo(cx + hw, cy + depth);
    ctx.closePath();
    ctx.fill();

    // Top diamond face
    ctx.fillStyle = topColor;
    ctx.beginPath();
    ctx.moveTo(cx, cy - hh);
    ctx.lineTo(cx + hw, cy);
    ctx.lineTo(cx, cy + hh);
    ctx.lineTo(cx - hw, cy);
    ctx.closePath();
    ctx.fill();

    // Crisp arcade bevel outline
    ctx.strokeStyle = options.borderColor || 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = options.borderWidth || 1.25;
    ctx.stroke();

    // Optional flash highlight when player lands
    if (options.highlightAlpha > 0) {
      ctx.fillStyle = `rgba(255, 255, 255, ${options.highlightAlpha.toFixed(2)})`;
      ctx.fill();
    }
  }

  function drawSpikeTileDetails(ctx, cx, cy, tileW, tileH, time) {
    // Warning inner diamond
    const iw = tileW * 0.34;
    const ih = tileH * 0.34;
    const pulse = 0.55 + 0.35 * Math.sin(time * 5);

    ctx.fillStyle = `rgba(255, 59, 92, ${(0.25 * pulse).toFixed(2)})`;
    ctx.beginPath();
    ctx.moveTo(cx, cy - ih);
    ctx.lineTo(cx + iw, cy);
    ctx.lineTo(cx, cy + ih);
    ctx.lineTo(cx - iw, cy);
    ctx.closePath();
    ctx.fill();

    // Draw 4 sharp 3D metallic spikes
    const offsets = [
      [0, -tileH * 0.16],
      [-tileW * 0.14, 0],
      [tileW * 0.14, 0],
      [0, tileH * 0.16],
    ];
    const spikeH = tileH * 0.38;
    const spikeBase = tileW * 0.085;

    for (const [ox, oy] of offsets) {
      const sx = cx + ox;
      const sy = cy + oy;
      // Left shaded face
      ctx.fillStyle = '#d0d7ec';
      ctx.beginPath();
      ctx.moveTo(sx, sy - spikeH);
      ctx.lineTo(sx - spikeBase, sy);
      ctx.lineTo(sx, sy + spikeBase * 0.45);
      ctx.closePath();
      ctx.fill();

      // Right darker face
      ctx.fillStyle = '#7e89ab';
      ctx.beginPath();
      ctx.moveTo(sx, sy - spikeH);
      ctx.lineTo(sx + spikeBase, sy);
      ctx.lineTo(sx, sy + spikeBase * 0.45);
      ctx.closePath();
      ctx.fill();

      // Crimson danger tip
      ctx.fillStyle = '#ff3b5c';
      ctx.beginPath();
      ctx.arc(sx, sy - spikeH, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawActionMaskPortal(ctx, cx, cy, tileW, tileH, time, carryingCount, remainingAll) {
    const pulse = 0.5 + 0.5 * Math.sin(time * 4.5);
    const activeGlow = carryingCount > 0 || remainingAll === 0;

    // Glowing elliptical warp rings on the portal surface
    ctx.save();
    for (let i = 0; i < 3; i++) {
      const scale = 0.35 + ((time * 0.65 + i * 0.33) % 1) * 0.65;
      const alpha = (1 - scale) * (activeGlow ? 0.8 : 0.45);
      ctx.strokeStyle = activeGlow
        ? `rgba(255, 212, 59, ${alpha.toFixed(2)})`
        : `rgba(44, 245, 255, ${alpha.toFixed(2)})`;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, tileW * 0.34 * scale, tileH * 0.34 * scale, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Center Action-Mask crest (stylized blue/gold hero visor & lightning V)
    const crestScale = tileW / 68;
    ctx.translate(cx, cy - 3 * crestScale);
    ctx.scale(crestScale, crestScale);

    // Mask silhouette
    ctx.fillStyle = activeGlow ? '#ffd43b' : '#2cf5ff';
    ctx.beginPath();
    ctx.moveTo(-14, -4);
    ctx.quadraticCurveTo(0, -10, 14, -4);
    ctx.lineTo(11, 5);
    ctx.lineTo(4, 2);
    ctx.lineTo(0, 7);
    ctx.lineTo(-4, 2);
    ctx.lineTo(-11, 5);
    ctx.closePath();
    ctx.fill();

    // Heroic visor eye slits
    ctx.fillStyle = '#0c1230';
    ctx.beginPath();
    ctx.ellipse(-6, -1, 3.6, 2, -0.2, 0, Math.PI * 2);
    ctx.ellipse(6, -1, 3.6, 2, 0.2, 0, Math.PI * 2);
    ctx.fill();

    // Subtle upward warp beam when carrying Chocobi boxes
    if (carryingCount > 0) {
      const grad = ctx.createLinearGradient(0, 0, 0, -56);
      grad.addColorStop(0, `rgba(255, 212, 59, ${(0.28 + 0.15 * pulse).toFixed(2)})`);
      grad.addColorStop(1, 'rgba(44, 245, 255, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(-16, 0);
      ctx.lineTo(16, 0);
      ctx.lineTo(10, -56);
      ctx.lineTo(-10, -56);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }

  /**
   * Draws a glowing pink/green hexagonal Chocobi snack box in 2.5D isometric view.
   */
  function drawChocobiBox(ctx, cx, cy, tileW, time, phase = 0, scaleOverride = 1) {
    const scale = (tileW / 72) * scaleOverride;
    const bob = Math.sin(time * 4.2 + phase) * 4.2 * scale;

    ctx.save();
    // Ground shadow pulsing inversely with bob height
    const shadowScale = 1 - Math.sin(time * 4.2 + phase) * 0.08;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
    ctx.beginPath();
    ctx.ellipse(cx, cy + 2 * scale, 12.5 * scale * shadowScale, 6.2 * scale * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(cx, cy - 13 * scale + bob);
    ctx.scale(scale, scale);

    // Soft outer pink/green aura glow
    const glowR = 22 + Math.sin(time * 5 + phase) * 3;
    const aura = ctx.createRadialGradient(0, 2, 2, 0, 2, glowR);
    aura.addColorStop(0, 'rgba(255, 79, 163, 0.6)');
    aura.addColorStop(0.55, 'rgba(61, 255, 139, 0.3)');
    aura.addColorStop(1, 'rgba(255, 79, 163, 0)');
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(0, 2, glowR, 0, Math.PI * 2);
    ctx.fill();

    // Hexagonal box body (extruded side band)
    const rx = 13;
    const ry = 7.6;
    const boxH = 12.5;

    // Left front face (pink)
    ctx.fillStyle = '#e02482';
    ctx.beginPath();
    ctx.moveTo(-rx, 0);
    ctx.lineTo(-rx * 0.5, ry);
    ctx.lineTo(-rx * 0.5, ry + boxH);
    ctx.lineTo(-rx, boxH);
    ctx.closePath();
    ctx.fill();

    // Center front face (vibrant Chocobi green panel with pink label strip)
    ctx.fillStyle = '#20d46c';
    ctx.beginPath();
    ctx.moveTo(-rx * 0.5, ry);
    ctx.lineTo(rx * 0.5, ry);
    ctx.lineTo(rx * 0.5, ry + boxH);
    ctx.lineTo(-rx * 0.5, ry + boxH);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#ff63b1';
    ctx.fillRect(-rx * 0.38, ry + 3.4, rx * 0.76, 4.4);

    // Right front face (deep magenta)
    ctx.fillStyle = '#b01c63';
    ctx.beginPath();
    ctx.moveTo(rx * 0.5, ry);
    ctx.lineTo(rx, 0);
    ctx.lineTo(rx, boxH);
    ctx.lineTo(rx * 0.5, ry + boxH);
    ctx.closePath();
    ctx.fill();

    // Crisp dark outline around lower prism
    ctx.strokeStyle = '#380928';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(-rx, 0);
    ctx.lineTo(-rx, boxH);
    ctx.lineTo(-rx * 0.5, ry + boxH);
    ctx.lineTo(rx * 0.5, ry + boxH);
    ctx.lineTo(rx, boxH);
    ctx.lineTo(rx, 0);
    ctx.stroke();

    // Top hexagonal lid
    ctx.fillStyle = '#ff69b4';
    ctx.beginPath();
    ctx.moveTo(-rx, 0);
    ctx.lineTo(-rx * 0.5, -ry);
    ctx.lineTo(rx * 0.5, -ry);
    ctx.lineTo(rx, 0);
    ctx.lineTo(rx * 0.5, ry);
    ctx.lineTo(-rx * 0.5, ry);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#ffd43b';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Green star emblem on top lid
    ctx.fillStyle = '#3dff8b';
    ctx.beginPath();
    ctx.moveTo(0, -4.6);
    ctx.lineTo(2.8, -1.2);
    ctx.lineTo(6.6, 0);
    ctx.lineTo(2.8, 1.8);
    ctx.lineTo(0, 4.6);
    ctx.lineTo(-2.8, 1.8);
    ctx.lineTo(-6.6, 0);
    ctx.lineTo(-2.8, -1.2);
    ctx.closePath();
    ctx.fill();

    // Orbiting mini sparkle stars
    for (let i = 0; i < 2; i++) {
      const a = time * 3.2 + phase + i * Math.PI;
      const sx = Math.cos(a) * 16;
      const sy = Math.sin(a) * 6 - 3;
      ctx.fillStyle = i === 0 ? '#ffd43b' : '#3dff8b';
      ctx.beginPath();
      ctx.arc(sx, sy, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /**
   * Draws a patrolling grumpy Green Bell-Pepper monster in 2.5D isometric style.
   */
  function drawBellPepperEnemy(ctx, cx, cy, tileW, hopZ, time) {
    const scale = tileW / 72;

    ctx.save();
    // Dynamic shadow shrinking during hop
    const shadowScale = Math.max(0.45, 1 - hopZ / 45);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.beginPath();
    ctx.ellipse(cx, cy + 2 * scale, 13 * scale * shadowScale, 6.5 * scale * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();

    const wiggle = Math.sin(time * 9) * 0.07;
    ctx.translate(cx, cy - hopZ * scale);
    ctx.scale(scale, scale);
    ctx.rotate(wiggle);

    // Outer side lobes with crisp dark outline so it pops even on green tiles
    ctx.strokeStyle = '#0a2e19';
    ctx.lineWidth = 1.6;
    ctx.fillStyle = '#188547';
    ctx.beginPath();
    ctx.ellipse(-6.2, -12, 7.6, 11.5, -0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.ellipse(6.2, -12, 7.6, 11.5, 0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Center glossy pepper lobe
    ctx.fillStyle = '#32df7a';
    ctx.beginPath();
    ctx.ellipse(0, -13, 8.8, 12.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Specular highlight
    ctx.fillStyle = 'rgba(255, 255, 255, 0.38)';
    ctx.beginPath();
    ctx.ellipse(-3.6, -17.5, 2.2, 4.4, -0.25, 0, Math.PI * 2);
    ctx.fill();

    // Calyx & curly green stem on top
    ctx.fillStyle = '#125c30';
    ctx.beginPath();
    ctx.ellipse(0, -24.2, 4.8, 2.1, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#0e4725';
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(0, -24.5);
    ctx.quadraticCurveTo(2.5, -31.5, 6.5, -29);
    ctx.stroke();

    // Grumpy eyes & furrowed brows
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(-4, -14, 3.1, 0, Math.PI * 2);
    ctx.arc(4, -14, 3.1, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#111622';
    ctx.beginPath();
    ctx.arc(-3.5, -13.6, 1.5, 0, Math.PI * 2);
    ctx.arc(3.5, -13.6, 1.5, 0, Math.PI * 2);
    ctx.fill();

    // Angry V-brows
    ctx.strokeStyle = '#0a2614';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(-7.8, -17.8);
    ctx.lineTo(-1.3, -15.3);
    ctx.moveTo(7.8, -17.8);
    ctx.lineTo(1.3, -15.3);
    ctx.stroke();

    // Grumpy frowning scowl
    ctx.strokeStyle = '#0a2614';
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.arc(0, -6.8, 3.8, Math.PI + 0.35, -0.35);
    ctx.stroke();

    ctx.restore();
  }

  /**
   * Draws the Shin-chan-inspired 2.5D chibi boy player character.
   */
  function drawChibiPlayer(ctx, cx, cy, tileW, player, time) {
    const scale = tileW / 72;
    const hopZ = player.hopZ;

    ctx.save();
    // Ground shadow (shrinks & softens proportionally during hop, fades if falling)
    if (!player.falling || player.fallScale > 0.2) {
      const shadowFactor = Math.max(0.38, 1 - hopZ / 52) * (player.falling ? player.fallScale : 1);
      ctx.fillStyle = `rgba(0, 0, 0, ${(0.44 * shadowFactor).toFixed(2)})`;
      ctx.beginPath();
      ctx.ellipse(
        cx,
        cy + 2 * scale,
        14 * scale * shadowFactor,
        7.2 * scale * shadowFactor,
        0,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }

    // Blink during invulnerability frames
    if (player.invulnTimer > 0 && Math.floor(time * 16) % 2 === 0) {
      ctx.globalAlpha = 0.42;
    }

    const totalScale = scale * (player.falling ? player.fallScale : 1);
    const fallOffset = player.falling ? player.fallDropY : 0;

    // Bouncy squash & stretch during hop + idle bounce
    let sx = 1;
    let sy = 1;
    if (player.hopping) {
      const p = player.hopT;
      if (p < 0.22) {
        sx = 0.9;
        sy = 1.12;
      } else if (p > 0.8) {
        sx = 1.12;
        sy = 0.88;
      }
    } else {
      const breath = Math.sin(time * 5.6) * 0.04;
      sx = 1 - breath;
      sy = 1 + breath;
    }

    const facingRight = player.dir.dc > 0 || player.dir.dr < 0 ? 1 : -1;

    ctx.translate(cx, cy - hopZ * scale + fallOffset);
    ctx.scale(totalScale * sx, totalScale * sy);

    // Little white socks & yellow sneakers (kick playfully during hop)
    const kick = player.hopping ? Math.sin(player.hopT * Math.PI) * 3.8 : 0;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-7, -5.2 - kick * 0.4, 5, 3.2);
    ctx.fillStyle = '#ffd43b';
    ctx.strokeStyle = '#8c6700';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.ellipse(-4.5, -1.5 - kick * 0.4, 4.3, 2.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(2, -5.2 + kick * 0.4, 5, 3.2);
    ctx.fillStyle = '#ffd43b';
    ctx.beginPath();
    ctx.ellipse(4.5, -1.5 + kick * 0.4, 4.3, 2.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Yellow shorts
    ctx.fillStyle = '#ffd60a';
    ctx.beginPath();
    ctx.roundRect(-8.8, -12.2, 17.6, 7.6, 3);
    ctx.fill();
    ctx.strokeStyle = '#9c7400';
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Bright red t-shirt torso & short sleeves
    ctx.fillStyle = '#ef233c';
    ctx.beginPath();
    ctx.roundRect(-9.8, -23.2, 19.6, 12.6, 4.5);
    ctx.fill();
    ctx.strokeStyle = '#8d081d';
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Little arms raising joyfully during hop
    const armAngle = player.hopping ? -0.72 : 0.28;
    ctx.fillStyle = '#ffd2b3';
    ctx.save();
    ctx.translate(-9.8, -19.6);
    ctx.rotate(-armAngle);
    ctx.fillStyle = '#ef233c';
    ctx.beginPath();
    ctx.roundRect(-3.6, -2.2, 4.4, 4.6, 1.8);
    ctx.fill();
    ctx.fillStyle = '#ffd2b3';
    ctx.beginPath();
    ctx.ellipse(-4.2, 1.8, 3.1, 2.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.translate(9.8, -19.6);
    ctx.rotate(armAngle);
    ctx.fillStyle = '#ef233c';
    ctx.beginPath();
    ctx.roundRect(-0.8, -2.2, 4.4, 4.6, 1.8);
    ctx.fill();
    ctx.fillStyle = '#ffd2b3';
    ctx.beginPath();
    ctx.ellipse(4.2, 1.8, 3.1, 2.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Cute side ears
    const lookX = facingRight * 1.6;
    ctx.fillStyle = '#f5bfa0';
    ctx.beginPath();
    ctx.ellipse(-12.6, -31.5, 2.6, 3.4, 0, 0, Math.PI * 2);
    ctx.ellipse(12.6, -31.5, 2.6, 3.4, 0, 0, Math.PI * 2);
    ctx.fill();

    // Plump chibi head (classic rounded cheek silhouette)
    ctx.fillStyle = '#ffd2b3';
    ctx.beginPath();
    ctx.ellipse(0, -32.6, 13.6, 11.6, 0, 0, Math.PI * 2);
    ctx.fill();
    // Chubby lower cheek bulge
    ctx.beginPath();
    ctx.ellipse(lookX * 1.4, -29.4, 12, 7.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#c88c6b';
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Short cropped black hair cap
    ctx.fillStyle = '#171923';
    ctx.beginPath();
    ctx.arc(0, -34.6, 13.5, Math.PI * 1.04, Math.PI * 1.96);
    ctx.quadraticCurveTo(8, -36.2, 0, -37);
    ctx.quadraticCurveTo(-8, -36.2, -13.3, -33.9);
    ctx.closePath();
    ctx.fill();

    // Iconic rosy pink cheeks
    ctx.fillStyle = 'rgba(255, 86, 136, 0.68)';
    ctx.beginPath();
    ctx.ellipse(-7.6 + lookX, -28.6, 3.5, 2.2, 0, 0, Math.PI * 2);
    ctx.ellipse(7.6 + lookX, -28.6, 3.5, 2.2, 0, 0, Math.PI * 2);
    ctx.fill();

    // Big round expressive eyes + highlights
    ctx.fillStyle = '#12131c';
    ctx.beginPath();
    ctx.arc(-4.2 + lookX, -32, 2.35, 0, Math.PI * 2);
    ctx.arc(4.2 + lookX, -32, 2.35, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(-4.8 + lookX, -32.7, 0.9, 0, Math.PI * 2);
    ctx.arc(3.6 + lookX, -32.7, 0.9, 0, Math.PI * 2);
    ctx.fill();

    // Signature thick curved black eyebrows!
    const browBounce = player.hopping ? -1.6 : Math.sin(time * 5.6) * 0.4;
    ctx.strokeStyle = '#101117';
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-8.4 + lookX, -36.2 + browBounce);
    ctx.quadraticCurveTo(-5.4 + lookX, -38.4 + browBounce, -2.4 + lookX, -36.4 + browBounce);
    ctx.moveTo(2.4 + lookX, -36.4 + browBounce);
    ctx.quadraticCurveTo(5.4 + lookX, -38.4 + browBounce, 8.4 + lookX, -36.2 + browBounce);
    ctx.stroke();

    // Playful tiny mouth
    ctx.fillStyle = '#c94a58';
    ctx.beginPath();
    ctx.ellipse(lookX, -26.3, 2.2, player.hopping ? 2.2 : 1.3, 0, 0, Math.PI * 2);
    ctx.fill();

    // Carried Chocobi boxes floating playfully above Shin-chan's head!
    if (player.carried > 0 && !player.falling) {
      const showCount = Math.min(3, player.carried);
      for (let i = 0; i < showCount; i++) {
        const offsetX = (i - (showCount - 1) / 2) * 14;
        const bobY = -52 - i * 4 + Math.sin(time * 6 + i) * 2.5;
        ctx.save();
        ctx.translate(offsetX, bobY);
        ctx.fillStyle = '#ff63b1';
        ctx.strokeStyle = '#ffd43b';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(-6, 0);
        ctx.lineTo(-3, -4);
        ctx.lineTo(3, -4);
        ctx.lineTo(6, 0);
        ctx.lineTo(3, 4);
        ctx.lineTo(-3, 4);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#3dff8b';
        ctx.beginPath();
        ctx.arc(0, 0, 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      if (player.carried > 1) {
        ctx.font = '900 10px "Courier New", monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#ffd43b';
        ctx.strokeStyle = '#090b1a';
        ctx.lineWidth = 3;
        ctx.strokeText(`x${player.carried}`, 0, -64);
        ctx.fillText(`x${player.carried}`, 0, -64);
      }
    }

    ctx.restore();
  }

  /* =========================================================================
   * 6. MAIN GAME CONTROLLER
   * ========================================================================= */
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');
  const stageWrapper = document.getElementById('stage-wrapper');

  // HUD & UI DOM references
  const dom = {
    stage: document.getElementById('hud-stage'),
    score: document.getElementById('hud-score'),
    best: document.getElementById('hud-best'),
    chocobi: document.getElementById('hud-chocobi'),
    carry: document.getElementById('hud-carry'),
    time: document.getElementById('hud-time'),
    lives: document.getElementById('hud-lives'),
    playerTag: document.getElementById('hud-player-tag'),
    medalTag: document.getElementById('hud-medal-tag'),
    btnTheme: document.getElementById('btn-theme-toggle'),
    btnDpad: document.getElementById('btn-dpad-toggle'),
    btnMute: document.getElementById('btn-mute'),
    btnLeaderboardToggle: document.getElementById('btn-leaderboard-toggle'),
    btnCloseLeaderboard: document.getElementById('btn-close-leaderboard'),
    btnRestartHud: document.getElementById('btn-restart-hud'),
    hudCloudStatus: document.getElementById('hud-cloud-status'),
    mobileDpad: document.getElementById('mobile-dpad'),
    leaderboardPanel: document.getElementById('leaderboard-panel'),
    leaderboardList: document.getElementById('leaderboard-list'),
    milestoneList: document.getElementById('milestone-list'),
    panelStatusPill: document.getElementById('panel-status-pill'),
    panelStorageNote: document.getElementById('panel-storage-note'),
    panelUidTag: document.getElementById('panel-uid-tag'),
    panelPersonalBest: document.getElementById('panel-personal-best'),
    panelPersonalMedal: document.getElementById('panel-personal-medal'),
    // Overlays
    startOverlay: document.getElementById('start-overlay'),
    startForm: document.getElementById('start-form'),
    nicknameInput: document.getElementById('nickname-input'),
    startBestScore: document.getElementById('start-best-score'),
    startBestMedal: document.getElementById('start-best-medal'),
    clearOverlay: document.getElementById('stage-clear-overlay'),
    clearTitle: document.getElementById('clear-title'),
    clearStageBonus: document.getElementById('clear-stage-bonus'),
    clearTimeBonus: document.getElementById('clear-time-bonus'),
    clearTotalScore: document.getElementById('clear-total-score'),
    clearMedalBanner: document.getElementById('clear-medal-banner'),
    btnNextStage: document.getElementById('btn-next-stage'),
    gameoverOverlay: document.getElementById('gameover-overlay'),
    gameoverReason: document.getElementById('gameover-reason'),
    gameoverNewBest: document.getElementById('gameover-new-best'),
    gameoverPlayer: document.getElementById('gameover-player'),
    gameoverStage: document.getElementById('gameover-stage'),
    gameoverMedal: document.getElementById('gameover-medal'),
    gameoverScore: document.getElementById('gameover-score'),
    btnPlayAgain: document.getElementById('btn-play-again'),
    btnChangeNick: document.getElementById('btn-change-nick'),
  };

  const audio = new RetroAudio();
  const effects = new EffectsSystem();
  const stars = createStarfield(70);
  const cloudService = new CloudLeaderboardService(() => {
    renderLeaderboardAndMilestones();
    syncHud();
  });

  const isCoarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

  const state = {
    mode: 'START', // 'START' | 'PLAYING' | 'STAGE_CLEAR' | 'GAME_OVER'
    nickname: LocalPrefsStore.getNickname(),
    personalBest: LocalPrefsStore.getOfflineBest(),
    score: 0,
    lives: 3,
    stageNum: 1,
    level: null,
    deposited: 0,
    timeLeft: 60,
    elapsed: 0,
    highestMedalInRun: null,
    tileFlashes: new Map(), // "r,c" -> alpha
    dpadVisible: LocalPrefsStore.getFlag(STORAGE_KEYS.DPAD, isCoarsePointer),
    theme: LocalPrefsStore.getTheme(),
    runStartBest: 0,
    celebratedNewBest: false,
    player: {
      r: 3,
      c: 3,
      fromR: 3,
      fromC: 3,
      toR: 3,
      toC: 3,
      hopping: false,
      hopT: 0,
      hopZ: 0,
      dir: DIRS.SE,
      queuedDir: null,
      carried: 0,
      invulnTimer: 0,
      falling: false,
      fallTimer: 0,
      fallScale: 1,
      fallDropY: 0,
    },
    metrics: {
      width: 800,
      height: 600,
      tileW: 68,
      tileH: 34,
      depth: 14,
      originX: 400,
      originY: 160,
    },
  };

  /* -------------------- Projection & Resize -------------------- */
  function updateCanvasMetrics() {
    const rect = stageWrapper.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(280, Math.floor(rect.width));
    const h = Math.max(260, Math.floor(rect.height));

    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const gridSpan = state.level ? Math.max(state.level.rows, state.level.cols) : 7;
    const availW = w * 0.88;
    const availH = h * (state.dpadVisible && w < 640 ? 0.66 : 0.74);

    const tileWFromW = availW / gridSpan;
    const tileWFromH = (availH / gridSpan) * 2;
    const tileW = Math.max(36, Math.min(82, Math.min(tileWFromW, tileWFromH)));
    const tileH = tileW * 0.5;
    const depth = Math.max(9, Math.round(tileW * 0.22));

    const boardHeight = gridSpan * tileH;
    const originX = w * 0.5;
    const originY = (h - boardHeight) * 0.5 + tileH * 0.45;

    state.metrics = { width: w, height: h, tileW, tileH, depth, originX, originY };
  }

  function isoToScreen(r, c) {
    const { tileW, tileH, originX, originY } = state.metrics;
    return {
      x: originX + (c - r) * (tileW * 0.5),
      y: originY + (c + r) * (tileH * 0.5),
    };
  }

  /* -------------------- HUD & Leaderboard Sync -------------------- */
  function renderLeaderboardAndMilestones() {
    const isCloud = cloudService.status === 'CLOUD';
    const best = cloudService.getPersonalBest();
    state.personalBest = best;
    const bestMedal = getMedalForScore(best);

    // Status indicators (CLOUD vs OFFLINE)
    dom.hudCloudStatus.textContent = isCloud ? 'CLOUD' : 'OFFLINE';
    dom.hudCloudStatus.classList.toggle('cloud', isCloud);
    dom.hudCloudStatus.classList.toggle('offline', !isCloud);

    dom.panelStatusPill.textContent = isCloud ? 'CLOUD • LIVE GLOBAL' : 'OFFLINE • LOCAL PLAY';
    dom.panelStatusPill.classList.toggle('cloud', isCloud);
    dom.panelStatusPill.classList.toggle('offline', !isCloud);

    dom.panelStorageNote.textContent = isCloud
      ? 'Connected via Firebase Anonymous Auth & Cloud Firestore (real-time top 10).'
      : 'Offline mode: gameplay works normally. Cloud leaderboard will sync when online.';

    dom.panelUidTag.textContent = cloudService.uid
      ? `UID: ${cloudService.uid.slice(0, 6)}…`
      : '';

    dom.panelPersonalBest.textContent = best.toLocaleString();
    dom.panelPersonalMedal.textContent = bestMedal ? `${bestMedal.icon} ${bestMedal.name}` : 'NO MEDAL';
    dom.startBestScore.textContent = best.toLocaleString();
    dom.startBestMedal.textContent = bestMedal ? `${bestMedal.icon} ${bestMedal.name}` : 'NONE';

    // Milestones list
    dom.milestoneList.innerHTML = '';
    for (const m of MILESTONES) {
      const unlocked = best >= m.score || state.score >= m.score;
      const li = document.createElement('li');
      li.className = `milestone-item${unlocked ? ' unlocked' : ''}`;
      li.innerHTML = `<span>${m.icon} ${m.name}</span><strong>${m.score.toLocaleString()} pts</strong>`;
      dom.milestoneList.appendChild(li);
    }

    // Shared global top 10 leaderboard
    dom.leaderboardList.innerHTML = '';
    if (!isCloud && cloudService.topEntries.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'lb-empty';
      empty.textContent = 'Offline mode: connect to the internet to view the global top 10.';
      dom.leaderboardList.appendChild(empty);
      return;
    }

    if (cloudService.topEntries.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'lb-empty';
      empty.textContent = 'No global scores recorded yet. Be the first on the board!';
      dom.leaderboardList.appendChild(empty);
      return;
    }

    cloudService.topEntries.forEach((entry, idx) => {
      const medal = getMedalForScore(entry.bestScore);
      const medalLabel = medal ? `${medal.icon} ${medal.name}` : 'No Medal';
      const isSelf = cloudService.uid && entry.uid === cloudService.uid;
      const topClass = idx === 0 ? ' top-1' : idx === 1 ? ' top-2' : idx === 2 ? ' top-3' : '';
      const rankBadge =
        idx === 0 ? '🥇 #1' : idx === 1 ? '🥈 #2' : idx === 2 ? '🥉 #3' : `#${idx + 1}`;
      const li = document.createElement('li');
      li.className = `leaderboard-row${topClass}${isSelf ? ' is-self' : ''}`;
      li.innerHTML = `
        <span class="lb-rank">${rankBadge}</span>
        <div>
          <span class="lb-name">${escapeHtml(entry.playerName)}${isSelf ? ' (YOU)' : ''}</span>
          <span class="lb-meta">${escapeHtml(medalLabel)}</span>
        </div>
        <span class="lb-score">${Number(entry.bestScore).toLocaleString()}</span>
      `;
      dom.leaderboardList.appendChild(li);
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function syncHud() {
    const lvl = state.level;
    dom.stage.textContent = String(state.stageNum);
    dom.score.textContent = state.score.toLocaleString();
    dom.best.textContent = Math.max(state.personalBest, state.score).toLocaleString();
    dom.chocobi.textContent = lvl ? `${state.deposited}/${lvl.totalChocobi}` : '0/0';
    dom.carry.textContent = String(state.player.carried);

    const secs = Math.max(0, Math.ceil(state.timeLeft));
    dom.time.textContent = String(secs);
    dom.time.style.color = secs <= 10 ? '#ff3b5c' : '#f5f7ff';

    dom.lives.textContent = state.lives > 0 ? '♥'.repeat(state.lives) : '—';
    dom.playerTag.textContent = `PLAYER: ${state.nickname}`;

    const runMedal = getMedalForScore(state.score);
    dom.medalTag.textContent = runMedal ? `${runMedal.icon} ${runMedal.name}` : 'NO MEDAL';
  }

  function syncToggleButtons() {
    const isDay = state.theme === 'day';
    if (document.body && document.body.classList) {
      document.body.classList.toggle('theme-day', isDay);
    }
    dom.btnTheme.setAttribute('aria-pressed', String(isDay));
    dom.btnTheme.textContent = isDay ? '☀️ DAY' : '🌙 NIGHT';

    dom.btnMute.setAttribute('aria-pressed', String(audio.muted));
    dom.btnMute.textContent = audio.muted ? '🔇 MUTE' : '🔊 SFX';

    dom.btnDpad.setAttribute('aria-pressed', String(state.dpadVisible));
    dom.mobileDpad.classList.toggle('hidden', !state.dpadVisible);
  }

  /* -------------------- Stage & Run Lifecycle -------------------- */
  function loadStage(stageNum) {
    state.stageNum = stageNum;
    state.level = buildStage(stageNum);
    state.deposited = 0;
    state.timeLeft = state.level.timeLimit;
    state.tileFlashes.clear();
    effects.clear();

    const p = state.player;
    p.r = state.level.portal.r;
    p.c = state.level.portal.c;
    p.fromR = p.r;
    p.fromC = p.c;
    p.toR = p.r;
    p.toC = p.c;
    p.hopping = false;
    p.hopT = 0;
    p.hopZ = 0;
    p.dir = DIRS.SE;
    p.queuedDir = null;
    p.carried = 0;
    p.invulnTimer = 1.1;
    p.falling = false;
    p.fallTimer = 0;
    p.fallScale = 1;
    p.fallDropY = 0;

    updateCanvasMetrics();
    syncHud();
  }

  function startNewRun() {
    state.nickname = LocalPrefsStore.setNickname(dom.nicknameInput.value || state.nickname);
    dom.nicknameInput.value = state.nickname;
    state.score = 0;
    state.lives = 3;
    state.highestMedalInRun = null;
    state.runStartBest = cloudService.getPersonalBest();
    state.celebratedNewBest = false;

    dom.startOverlay.classList.add('hidden');
    dom.clearOverlay.classList.add('hidden');
    dom.gameoverOverlay.classList.add('hidden');

    loadStage(1);
    state.mode = 'PLAYING';
    audio.ensureContext();
    renderLeaderboardAndMilestones();
    syncHud();
  }

  function triggerPersonalBestCelebration() {
    if (state.celebratedNewBest) return;
    state.celebratedNewBest = true;
    effects.spawnCelebration(state.metrics.width, state.metrics.height);
    audio.playMilestone();
    const pos = isoToScreen(state.player.r, state.player.c);
    effects.spawnPopup(pos.x, pos.y - 68, '★ NEW PERSONAL BEST! ★', '#ffd43b');
  }

  function addScore(points) {
    if (points <= 0) return;
    state.score += points;

    if (state.runStartBest > 0 && state.score > state.runStartBest && !state.celebratedNewBest) {
      triggerPersonalBestCelebration();
    }

    const medal = getMedalForScore(state.score);
    if (medal && (!state.highestMedalInRun || medal.score > state.highestMedalInRun.score)) {
      state.highestMedalInRun = medal;
      audio.playMilestone();
      const pos = isoToScreen(state.player.r, state.player.c);
      effects.spawnPopup(pos.x, pos.y - 54, `${medal.icon} ${medal.name.toUpperCase()}!`, '#3dff8b');
      renderLeaderboardAndMilestones();
    }
    syncHud();
  }

  /**
   * Returns any carried Chocobi boxes back onto safe empty tiles so a player death
   * never soft-locks the stage.
   */
  function returnCarriedChocobisToBoard() {
    const lvl = state.level;
    const p = state.player;
    if (!lvl || p.carried <= 0) return;

    const occupied = new Set(lvl.chocobis.map((b) => `${b.r},${b.c}`));
    occupied.add(`${lvl.portal.r},${lvl.portal.c}`);

    const candidates = [];
    for (let r = 0; r < lvl.rows; r++) {
      for (let c = 0; c < lvl.cols; c++) {
        if (lvl.grid[r][c] === TILE.NORMAL && !occupied.has(`${r},${c}`)) {
          candidates.push({ r, c });
        }
      }
    }
    shuffleArray(candidates);

    while (p.carried > 0 && candidates.length > 0) {
      const slot = candidates.pop();
      lvl.chocobis.push({
        id: Date.now() + Math.random(),
        r: slot.r,
        c: slot.c,
        phase: Math.random() * Math.PI * 2,
      });
      p.carried--;
    }
  }

  function respawnAtPortal() {
    const p = state.player;
    const portal = state.level.portal;
    p.r = portal.r;
    p.c = portal.c;
    p.fromR = portal.r;
    p.fromC = portal.c;
    p.toR = portal.r;
    p.toC = portal.c;
    p.hopping = false;
    p.hopT = 0;
    p.hopZ = 0;
    p.queuedDir = null;
    p.falling = false;
    p.fallTimer = 0;
    p.fallScale = 1;
    p.fallDropY = 0;
    p.invulnTimer = 1.6;
  }

  function hurtPlayer(reasonText, isFall = false) {
    if (state.mode !== 'PLAYING') return;
    const p = state.player;

    if (isFall) {
      audio.playFall();
    } else {
      audio.playHurt();
      const pos = isoToScreen(p.r, p.c);
      effects.spawnBurst(pos.x, pos.y - 16, ['#ff3b5c', '#ffd43b', '#ffffff'], 16, 130);
    }

    returnCarriedChocobisToBoard();
    state.lives -= 1;
    syncHud();

    if (state.lives <= 0) {
      triggerGameOver(reasonText);
    } else {
      respawnAtPortal();
    }
  }

  function triggerStageClear() {
    state.mode = 'STAGE_CLEAR';
    const stageBonus = 250 + state.stageNum * 50;
    const timeBonus = Math.ceil(state.timeLeft) * 15;
    const prevMedal = state.highestMedalInRun;

    addScore(stageBonus + timeBonus);
    audio.playStageClear();

    const portalPos = isoToScreen(state.level.portal.r, state.level.portal.c);
    effects.spawnBurst(portalPos.x, portalPos.y - 24, ['#ffd43b', '#2cf5ff', '#ff4fa3', '#3dff8b'], 28, 170);

    dom.clearTitle.textContent = `STAGE ${state.stageNum} CLEARED!`;
    dom.clearStageBonus.textContent = `+${stageBonus.toLocaleString()}`;
    dom.clearTimeBonus.textContent = `+${timeBonus.toLocaleString()}`;
    dom.clearTotalScore.textContent = state.score.toLocaleString();

    const nowMedal = getMedalForScore(state.score);
    if (nowMedal && (!prevMedal || nowMedal.score > prevMedal.score)) {
      dom.clearMedalBanner.textContent = `NEW MEDAL UNLOCKED: ${nowMedal.icon} ${nowMedal.name.toUpperCase()}!`;
      dom.clearMedalBanner.classList.remove('hidden');
    } else {
      dom.clearMedalBanner.classList.add('hidden');
    }

    dom.clearOverlay.classList.remove('hidden');
  }

  function triggerGameOver(reasonText) {
    state.mode = 'GAME_OVER';
    const currentScore = state.score;
    const prevBest = cloudService.getPersonalBest();
    const optimisticNewBest = currentScore > 0 && currentScore > prevBest;

    renderLeaderboardAndMilestones();
    syncHud();

    const medal = getMedalForScore(currentScore);
    dom.gameoverReason.textContent = reasonText;
    dom.gameoverPlayer.textContent = state.nickname;
    dom.gameoverStage.textContent = String(state.stageNum);
    dom.gameoverMedal.textContent = medal ? `${medal.icon} ${medal.name}` : 'NONE';
    dom.gameoverScore.textContent = currentScore.toLocaleString();
    dom.gameoverNewBest.classList.toggle('hidden', !optimisticNewBest);

    if (optimisticNewBest) {
      triggerPersonalBestCelebration();
    }

    dom.gameoverOverlay.classList.remove('hidden');

    cloudService
      .recordRun({ nickname: state.nickname, score: currentScore })
      .then((result) => {
        if (state.mode === 'GAME_OVER') {
          dom.gameoverNewBest.classList.toggle('hidden', !result.isNewBest || currentScore === 0);
        }
        if (result.isNewBest && currentScore > 0) {
          triggerPersonalBestCelebration();
        }
        renderLeaderboardAndMilestones();
        syncHud();
      });
  }

  /* -------------------- Player Movement & Tile Resolution -------------------- */
  const HOP_DURATION = 0.155;

  function requestMove(dir) {
    if (state.mode !== 'PLAYING') return;
    const p = state.player;
    if (p.falling) return;

    if (p.hopping) {
      p.queuedDir = dir;
      return;
    }

    startHop(dir);
  }

  function startHop(dir) {
    const p = state.player;
    p.dir = dir;
    p.fromR = p.r;
    p.fromC = p.c;
    p.toR = p.r + dir.dr;
    p.toC = p.c + dir.dc;
    p.hopping = true;
    p.hopT = 0;
    p.hopZ = 0;

    audio.playHop();
    const pos = isoToScreen(p.r, p.c);
    effects.spawnDust(pos.x, pos.y);
  }

  function resolveLandingTile() {
    const lvl = state.level;
    const p = state.player;
    const inBounds = p.r >= 0 && p.r < lvl.rows && p.c >= 0 && p.c < lvl.cols;
    const tileType = inBounds ? lvl.grid[p.r][p.c] : TILE.EMPTY;

    if (!inBounds || tileType === TILE.EMPTY) {
      p.falling = true;
      p.fallTimer = 0.42;
      p.fallScale = 1;
      p.fallDropY = 0;
      p.queuedDir = null;
      return;
    }

    state.tileFlashes.set(`${p.r},${p.c}`, 0.65);

    if (tileType === TILE.SPIKE && p.invulnTimer <= 0) {
      hurtPlayer('STEPPED ON SPIKES!', false);
      return;
    }

    // Check Chocobi pickup
    const boxIdx = lvl.chocobis.findIndex((b) => b.r === p.r && b.c === p.c);
    if (boxIdx !== -1) {
      lvl.chocobis.splice(boxIdx, 1);
      p.carried += 1;
      addScore(100);
      audio.playPickup();

      const pos = isoToScreen(p.r, p.c);
      effects.spawnBurst(pos.x, pos.y - 16, ['#ff4fa3', '#3dff8b', '#ffd43b'], 16, 125);
      effects.spawnPopup(pos.x, pos.y - 34, '+100', '#ff7eb6');
      syncHud();
    }

    // Check Action-Mask Portal deposit
    if (tileType === TILE.PORTAL && p.carried > 0) {
      const count = p.carried;
      const baseDeposit = count * 150;
      const comboBonus = count >= 2 ? (count - 1) * 75 : 0;
      const totalPts = baseDeposit + comboBonus;

      state.deposited += count;
      p.carried = 0;
      audio.playDeposit(count);

      const pos = isoToScreen(p.r, p.c);
      effects.spawnBurst(pos.x, pos.y - 12, ['#2cf5ff', '#ffd43b', '#ffffff'], 20, 145);
      effects.spawnPopup(
        pos.x,
        pos.y - 42,
        comboBonus > 0 ? `+${totalPts} COMBO!` : `+${totalPts}`,
        '#2cf5ff'
      );

      addScore(totalPts);
      syncHud();

      if (state.deposited >= lvl.totalChocobi) {
        triggerStageClear();
      }
    }
  }

  /* -------------------- Enemy Patrol AI -------------------- */
  function updateEnemies(dt) {
    const lvl = state.level;
    const p = state.player;

    for (const enemy of lvl.enemies) {
      if (enemy.moving) {
        enemy.moveT += dt / 0.24;
        if (enemy.moveT >= 1) {
          enemy.r = enemy.toR;
          enemy.c = enemy.toC;
          enemy.fromR = enemy.r;
          enemy.fromC = enemy.c;
          enemy.moving = false;
          enemy.moveT = 0;
          enemy.hopZ = 0;
          enemy.waitTimer = enemy.interval;
        } else {
          enemy.hopZ = Math.sin(enemy.moveT * Math.PI) * 18;
        }
      } else {
        enemy.waitTimer -= dt;
        if (enemy.waitTimer <= 0) {
          // Pick valid neighbor (only TILE.NORMAL, avoiding portal & spikes)
          const validDirs = [];
          for (let i = 0; i < DIR_LIST.length; i++) {
            const d = DIR_LIST[i];
            const nr = enemy.r + d.dr;
            const nc = enemy.c + d.dc;
            if (nr >= 0 && nr < lvl.rows && nc >= 0 && nc < lvl.cols) {
              if (lvl.grid[nr][nc] === TILE.NORMAL) {
                validDirs.push(i);
              }
            }
          }

          if (validDirs.length > 0) {
            const reverseIdx = (enemy.lastDirIdx + 2) % 4;
            let chosen = enemy.lastDirIdx;
            if (!validDirs.includes(chosen) || (validDirs.length > 1 && Math.random() < 0.28)) {
              const nonReverse = validDirs.filter((idx) => idx !== reverseIdx);
              const pool = nonReverse.length > 0 ? nonReverse : validDirs;
              chosen = pool[Math.floor(Math.random() * pool.length)];
            }
            const d = DIR_LIST[chosen];
            enemy.lastDirIdx = chosen;
            enemy.fromR = enemy.r;
            enemy.fromC = enemy.c;
            enemy.toR = enemy.r + d.dr;
            enemy.toC = enemy.c + d.dc;
            enemy.moving = true;
            enemy.moveT = 0;
          } else {
            enemy.waitTimer = enemy.interval;
          }
        }
      }

      // Collision check against player
      if (!p.falling && p.invulnTimer <= 0 && p.hopZ < 18) {
        const er = enemy.moving ? enemy.fromR + (enemy.toR - enemy.fromR) * enemy.moveT : enemy.r;
        const ec = enemy.moving ? enemy.fromC + (enemy.toC - enemy.fromC) * enemy.moveT : enemy.c;
        const pr = p.hopping ? p.fromR + (p.toR - p.fromR) * p.hopT : p.r;
        const pc = p.hopping ? p.fromC + (p.toC - p.fromC) * p.hopT : p.c;

        const dist = Math.hypot(er - pr, ec - pc);
        if (dist < 0.42) {
          hurtPlayer('GOT BELL-PEPPERED!', false);
          return;
        }
      }
    }
  }

  /* -------------------- Update & Render Loop -------------------- */
  let lastFrameTime = performance.now();

  function update(dt) {
    state.elapsed += dt;
    effects.update(dt);

    // Fade tile flashes
    for (const [key, alpha] of state.tileFlashes.entries()) {
      const next = alpha - dt * 2.2;
      if (next <= 0) state.tileFlashes.delete(key);
      else state.tileFlashes.set(key, next);
    }

    if (state.mode !== 'PLAYING' || !state.level) return;

    // Countdown stage timer
    state.timeLeft -= dt;
    if (state.timeLeft <= 0) {
      state.timeLeft = 0;
      syncHud();
      triggerGameOver("TIME'S UP!");
      return;
    }

    const p = state.player;
    if (p.invulnTimer > 0) {
      p.invulnTimer = Math.max(0, p.invulnTimer - dt);
    }

    // Falling into the void animation
    if (p.falling) {
      p.fallTimer -= dt;
      const progress = 1 - Math.max(0, p.fallTimer) / 0.42;
      p.fallScale = Math.max(0.05, 1 - progress * 0.9);
      p.fallDropY = progress * progress * 110;
      if (p.fallTimer <= 0) {
        hurtPlayer('FELL OFF THE EDGE!', true);
      }
      return;
    }

    // Hopping interpolation
    if (p.hopping) {
      p.hopT += dt / HOP_DURATION;
      if (p.hopT >= 1) {
        p.r = p.toR;
        p.c = p.toC;
        p.fromR = p.r;
        p.fromC = p.c;
        p.hopping = false;
        p.hopT = 0;
        p.hopZ = 0;

        resolveLandingTile();

        if (state.mode === 'PLAYING' && !p.falling && p.queuedDir) {
          const nextDir = p.queuedDir;
          p.queuedDir = null;
          startHop(nextDir);
        }
      } else {
        p.hopZ = 4 * 26 * p.hopT * (1 - p.hopT);
      }
    }

    updateEnemies(dt);
    syncHud();
  }

  function render() {
    const { width, height, tileW, tileH, depth } = state.metrics;
    drawBackground(ctx, width, height, state.elapsed, stars, state.theme);

    const lvl = state.level;
    if (!lvl) return;

    // 1. Draw floating isometric tiles in back-to-front order (r + c)
    for (let sum = 0; sum <= lvl.rows + lvl.cols - 2; sum++) {
      for (let r = 0; r < lvl.rows; r++) {
        const c = sum - r;
        if (c < 0 || c >= lvl.cols) continue;

        const tileType = lvl.grid[r][c];
        if (tileType === TILE.EMPTY) continue;

        const { x, y } = isoToScreen(r, c);
        const checker = (r + c) % 2 === 0;
        const flashAlpha = state.tileFlashes.get(`${r},${c}`) || 0;

        let topColor = checker ? lvl.palette.aTop : lvl.palette.bTop;
        let leftColor = lvl.palette.left;
        let rightColor = lvl.palette.right;
        let borderColor = 'rgba(255, 255, 255, 0.22)';

        if (tileType === TILE.PORTAL) {
          topColor = '#16245c';
          leftColor = '#0f1842';
          rightColor = '#0a102e';
          borderColor = '#2cf5ff';
        } else if (tileType === TILE.SPIKE) {
          topColor = '#4a1d34';
          leftColor = '#331123';
          rightColor = '#240b18';
          borderColor = '#ff3b5c';
        }

        drawIsoTile(ctx, x, y, tileW, tileH, depth, topColor, leftColor, rightColor, {
          borderColor,
          highlightAlpha: flashAlpha,
        });

        if (tileType === TILE.PORTAL) {
          drawActionMaskPortal(
            ctx,
            x,
            y,
            tileW,
            tileH,
            state.elapsed,
            state.player.carried,
            lvl.chocobis.length
          );
        } else if (tileType === TILE.SPIKE) {
          drawSpikeTileDetails(ctx, x, y, tileW, tileH, state.elapsed);
        }
      }
    }

    // 2. Collect dynamic entities and sort back-to-front by isometric depth (r + c)
    const drawList = [];

    for (const box of lvl.chocobis) {
      drawList.push({
        depthKey: box.r + box.c,
        draw: () => {
          const pos = isoToScreen(box.r, box.c);
          drawChocobiBox(ctx, pos.x, pos.y, tileW, state.elapsed, box.phase);
        },
      });
    }

    for (const enemy of lvl.enemies) {
      const er = enemy.moving ? enemy.fromR + (enemy.toR - enemy.fromR) * enemy.moveT : enemy.r;
      const ec = enemy.moving ? enemy.fromC + (enemy.toC - enemy.fromC) * enemy.moveT : enemy.c;
      drawList.push({
        depthKey: er + ec + 0.05,
        draw: () => {
          const pos = isoToScreen(er, ec);
          drawBellPepperEnemy(ctx, pos.x, pos.y, tileW, enemy.hopZ, state.elapsed);
        },
      });
    }

    const p = state.player;
    const pr = p.hopping ? p.fromR + (p.toR - p.fromR) * p.hopT : p.r;
    const pc = p.hopping ? p.fromC + (p.toC - p.fromC) * p.hopT : p.c;
    drawList.push({
      depthKey: pr + pc + 0.08,
      draw: () => {
        const pos = isoToScreen(pr, pc);
        drawChibiPlayer(ctx, pos.x, pos.y, tileW, p, state.elapsed);
      },
    });

    drawList.sort((a, b) => a.depthKey - b.depthKey);
    for (const item of drawList) {
      item.draw();
    }

    // 3. Particles & floating score popups on top
    effects.draw(ctx);
  }

  function gameLoop(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
    lastFrameTime = now;

    update(dt);
    render();
    requestAnimationFrame(gameLoop);
  }

  /* =========================================================================
   * 7. INPUT HANDLING (KEYBOARD, CANVAS SWIPE, ON-SCREEN D-PAD & UI EVENTS)
   * ========================================================================= */
  window.addEventListener('keydown', (e) => {
    if (document.activeElement === dom.nicknameInput) return;

    const key = e.key.toLowerCase();
    let dir = null;

    if (key === 'arrowup' || key === 'w') dir = DIRS.NE;
    else if (key === 'arrowright' || key === 'd') dir = DIRS.SE;
    else if (key === 'arrowdown' || key === 's') dir = DIRS.SW;
    else if (key === 'arrowleft' || key === 'a') dir = DIRS.NW;

    if (dir) {
      e.preventDefault();
      audio.ensureContext();
      requestMove(dir);
      return;
    }

    if ((key === 'enter' || key === ' ') && state.mode === 'START') {
      e.preventDefault();
      startNewRun();
    } else if ((key === 'enter' || key === ' ') && state.mode === 'STAGE_CLEAR') {
      e.preventDefault();
      advanceToNextStage();
    } else if ((key === 'enter' || key === ' ') && state.mode === 'GAME_OVER') {
      e.preventDefault();
      startNewRun();
    }
  });

  // Canvas swipe gesture support
  let swipeAnchor = null;
  let swipeTriggered = false;

  canvas.addEventListener('pointerdown', (e) => {
    if (state.mode !== 'PLAYING') return;
    audio.ensureContext();
    swipeAnchor = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    swipeTriggered = false;
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!swipeAnchor || swipeTriggered || e.pointerId !== swipeAnchor.pointerId) return;
    const dx = e.clientX - swipeAnchor.x;
    const dy = e.clientY - swipeAnchor.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 24) return;

    swipeTriggered = true;
    if (dx >= 0 && dy < 0) requestMove(DIRS.NE);
    else if (dx >= 0 && dy >= 0) requestMove(DIRS.SE);
    else if (dx < 0 && dy >= 0) requestMove(DIRS.SW);
    else requestMove(DIRS.NW);
  });

  function clearSwipe(e) {
    if (swipeAnchor && e.pointerId === swipeAnchor.pointerId) {
      swipeAnchor = null;
      swipeTriggered = false;
    }
  }
  canvas.addEventListener('pointerup', clearSwipe);
  canvas.addEventListener('pointercancel', clearSwipe);

  // On-screen D-pad buttons
  dom.mobileDpad.querySelectorAll('.dpad-btn').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      audio.ensureContext();
      const dirKey = btn.getAttribute('data-dir');
      if (dirKey && DIRS[dirKey]) {
        btn.classList.add('active');
        requestMove(DIRS[dirKey]);
      }
    });

    const release = () => btn.classList.remove('active');
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('pointerleave', release);
  });

  // UI Buttons & Forms
  function advanceToNextStage() {
    dom.clearOverlay.classList.add('hidden');
    loadStage(state.stageNum + 1);
    state.mode = 'PLAYING';
  }

  dom.startForm.addEventListener('submit', (e) => {
    e.preventDefault();
    startNewRun();
  });

  dom.btnNextStage.addEventListener('click', advanceToNextStage);

  dom.btnPlayAgain.addEventListener('click', startNewRun);

  dom.btnChangeNick.addEventListener('click', () => {
    dom.gameoverOverlay.classList.add('hidden');
    dom.startOverlay.classList.remove('hidden');
    state.mode = 'START';
    dom.nicknameInput.focus();
    dom.nicknameInput.select();
  });

  dom.btnRestartHud.addEventListener('click', startNewRun);

  dom.btnTheme.addEventListener('click', () => {
    state.theme = LocalPrefsStore.setTheme(state.theme === 'day' ? 'night' : 'day');
    syncToggleButtons();
  });

  dom.btnMute.addEventListener('click', () => {
    audio.setMuted(!audio.muted);
    syncToggleButtons();
    if (!audio.muted) audio.playHop();
  });

  dom.btnDpad.addEventListener('click', () => {
    state.dpadVisible = !state.dpadVisible;
    LocalPrefsStore.setFlag(STORAGE_KEYS.DPAD, state.dpadVisible);
    syncToggleButtons();
    updateCanvasMetrics();
  });

  dom.btnLeaderboardToggle.addEventListener('click', () => {
    dom.leaderboardPanel.classList.toggle('open');
  });

  dom.btnCloseLeaderboard.addEventListener('click', () => {
    dom.leaderboardPanel.classList.remove('open');
  });

  window.addEventListener('online', () => {
    if (!cloudService.initialized) {
      cloudService.init();
    } else if (!cloudService.unsubscribe) {
      cloudService.subscribeLeaderboard();
    } else {
      cloudService.status = 'CLOUD';
      renderLeaderboardAndMilestones();
    }
  });

  window.addEventListener('offline', () => {
    cloudService.setOffline();
  });

  window.addEventListener('resize', updateCanvasMetrics);
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(updateCanvasMetrics).observe(stageWrapper);
  }

  /* =========================================================================
   * 8. INITIALIZATION
   * ========================================================================= */
  dom.nicknameInput.value = state.nickname;
  loadStage(1);
  syncToggleButtons();
  renderLeaderboardAndMilestones();
  syncHud();
  updateCanvasMetrics();
  cloudService.init();
  requestAnimationFrame(gameLoop);
})();
