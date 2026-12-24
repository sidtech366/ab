/*
 * APEX 3D AI – Dual-Anchor (A-Retry / B-1R-Wait) + Trend Boost + 2-Round Plan & Multi-Game Console
 * Public API: window.ASOverlay.{togglePanel, start, stop, betOnce, setSource, _remount}
 */
(function () {
  'use strict';

  if (window.ASOverlay) {
    if (!document.getElementById('as-root')) window.ASOverlay._remount();
    return;
  }

  /* ============================ Config & Storage ============================ */
  const MAX_HISTORY = 200;
  const PAYOUT = 0.96;
  const RAND_START_ELAPSED = 2;     // Click Random 2s into round when RAND FILTER is ON
  const RAND_BUBBLE_MS = 5000;      // Wait full 5s for Random bubbling before reading
  const RAND_POLL_TRIES = 18;       // Extra ~3.6s poll window after 5s if popup lags
  const RAND_MIN_SEC_LEFT = 13;     // Auto-scan needs >=13s left
  const RAND_MANUAL_MIN_LEFT = 7;   // Manual tap allowed down to 7s left
  const BET_MIN_ELAPSED = 10;       // Earliest auto-bet trigger (10s elapsed)
  const CUTOFF_SEC = 5;             // Never click confirm at <=5s

  const LS_CFG = 'as_3d_cfg_v5';    // Bumped so new FLEX default activates immediately
  const LS_POS = 'as_3d_pos_v1';
  const LS_UI = 'as_3d_ui_v2';
  const LS_HIST = 'as_3d_hist_v3';
  const LS_GAMES = 'as_3d_games_v1';

  const ROW_RE = /(20\d{10,})\s+(\d)\s+(Big|Small)/gi;
  const BAL_RE = /[₹]\s*([\d,]+\.?\d*)/;

  const DEFAULTS = {
    realMode: false,        // Default SIM for safe testing; tap badge to switch REAL
    playPct: 5,             // % of current balance distributed across Round 1 levels
    levels: 4,              // Levels per round (customizable 1..25 for 2X, 1..16 for 3X)
    mult: 2,                // 2 = 2X, 3 = 3X (Round 2 continues straight from Round 1)
    targetProfit: 500,      // Auto-stop profit target (Rs)
    roundSec: 30,           // 30 or 60
    trendMode: 'flex',      // 'flex' (high-frequency, trend boosts) | 'confirm' (STRICT blocker)
    randFilter: false,      // Optional 5s Random button confirmation filter
    randAutoScan: true,     // Auto-click Random once per period when randFilter is ON
    simBalance: 1000,
  };

  function lsGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      const parsed = JSON.parse(raw);
      if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : fallback;
      return parsed && typeof parsed === 'object' ? Object.assign({}, fallback, parsed) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeUrl(raw) {
    const u = String(raw || '').trim();
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    return 'https://' + u;
  }

  function shortUrl(u) {
    try {
      const p = new URL(u);
      const tail = (p.pathname + p.hash).slice(0, 26);
      return p.hostname.replace(/^www\./, '') + (tail.length > 1 ? tail : '');
    } catch (e) {
      return String(u || '').slice(0, 32);
    }
  }

  function loadGames() {
    const list = lsGet(LS_GAMES, []);
    if (list.length === 0 && /^https?:\/\//i.test(window.location.href)) {
      const init = [{ name: 'Game 1 (Current)', url: window.location.href }];
      lsSet(LS_GAMES, init);
      return init;
    }
    return list;
  }

  let cfg = lsGet(LS_CFG, Object.assign({}, DEFAULTS));
  cfg.mult = Number(cfg.mult) === 3 ? 3 : 2;
  cfg.levels = Math.max(1, Math.min(cfg.mult === 3 ? 16 : 25, Math.floor(Number(cfg.levels) || 4)));
  cfg.playPct = Math.max(1, Math.min(100, Number(cfg.playPct) || 5));
  if (cfg.trendMode !== 'confirm' && cfg.trendMode !== 'flex') cfg.trendMode = 'flex';
  cfg.randFilter = !!cfg.randFilter;
  cfg.randAutoScan = cfg.randAutoScan !== false;

  let uiState = lsGet(LS_UI, { min: false, hidden: false, showHist: true });
  let games = loadGames();
  const savedHist = lsGet(LS_HIST, { rows: [], wins: 0, losses: 0 });

  const state = {
    running: false,
    round: 1,                  // 1 or 2
    level: 0,                  // 0 .. cfg.levels - 1
    waitingVirtualWin: false,  // After R1 finishes, wait 1 virtual win before R2
    sessionPool: 0,
    r1Plan: [],
    r2Plan: [],
    balance: cfg.simBalance,
    pnl: 0,
    wins: Number(savedHist.wins) || 0,
    losses: Number(savedHist.losses) || 0,
    historyLog: Array.isArray(savedHist.rows) ? savedHist.rows.slice(0, MAX_HISTORY) : [],

    // Dual-Anchor Sync State (hidden logic)
    dualReady: false,
    topPick: null,             // CH-A ('B' | 'S')
    botPick: null,             // CH-B ('B' | 'S')
    activeChannel: null,       // 'TOP' | 'BOT' | 'BOTH' | null
    channelWait: true,         // True only during initial 1R sync, B 1R wait, or A 2-miss re-sync
    aMissCount: 0,             // CH-A: allows 1 direct loss retry on A before switching/re-syncing
    bWaitCheck: false,         // CH-B: after 1 loss on B, waits 1 round and resumes B if B wins
    waitStreak: 0,             // Hard cap so waiting never drags past 1 round
    channelNote: 'Syncing',

    // 10-Period Trend Confirmation
    trendPick: null,           // 'B' | 'S' | null
    trendStrong: false,

    // Optional Random 5s Bubble Filter
    randPeriod: null,
    randStatus: 'idle',        // 'idle' | 'checking' | 'done' | 'error'
    randCountdown: 0,
    randNum: null,
    randPick: null,

    // Final Verdict
    confirmPick: null,         // 'B' | 'S' | null
    confirmSource: null,       // 'SYNC+' | 'SYNC' | 'A-RETRY' | 'LOCK' | 'TRIPLE' | 'MATCH' | 'B-WAIT' | 'T-WAIT' | 'R-WAIT' | null
    pendingBet: null,
    lastEval: null,
    lastAnalyzedPeriod: null,
    lastTargetPer: null,
    uiBusy: false,
  };

  let root = null;
  let showSettings = false;
  let showGames = false;
  let loopTimer = null;

  /* ============================ Helpers ============================ */
  const randMs = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fmt = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const keepAwake = on => { try { window.AndroidSuite && window.AndroidSuite.setKeepScreenOn(on); } catch (e) {} };
  const appScope = () => document.getElementById('app') || document.body;

  function nextPeriod(p) {
    try { return (BigInt(p) + 1n).toString(); }
    catch (e) { return String(Number(p) + 1); }
  }

  function shortP(p) {
    const s = String(p || '');
    return s.length > 4 ? s.slice(-4) : (s || '----');
  }

  function gtePeriod(a, b) {
    try { return BigInt(a) >= BigInt(b); }
    catch (e) { return String(a) >= String(b); }
  }

  function gtPeriod(a, b) {
    try { return BigInt(a) > BigInt(b); }
    catch (e) { return String(a) > String(b); }
  }

  function singleDigit(num) {
    let s = Math.abs(Math.floor(Number(num) || 0));
    while (s >= 10) {
      s = String(s).split('').reduce((acc, ch) => acc + Number(ch), 0);
    }
    return s;
  }

  function saveHistory() {
    lsSet(LS_HIST, {
      rows: state.historyLog.slice(0, MAX_HISTORY),
      wins: state.wins,
      losses: state.losses,
    });
  }

  function pushHistory(row) {
    if (state.historyLog.some(r => r.period === row.period)) return;
    state.historyLog.unshift(row);
    if (state.historyLog.length > MAX_HISTORY) state.historyLog.length = MAX_HISTORY;
    saveHistory();
  }

  function isVisible(el) {
    if (!el || el.closest('#as-root')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0.1;
  }

  /* ================= 2-Round Continuation Plan ================= */
  function buildTwoRoundSchedule(pool, levels, mult) {
    const M = Number(mult) === 3 ? 3 : 2;
    const maxL = M === 3 ? 16 : 25;
    const L = Math.max(1, Math.min(maxL, Math.floor(Number(levels) || 4)));
    const safePool = Math.max(0, Number(pool) || 0);

    const wSumR1 = (Math.pow(M, L) - 1) / (M - 1);
    const baseUnit = safePool / (wSumR1 || 1);

    const r1 = [];
    for (let i = 0; i < L; i++) {
      const exp = Math.min(i, M === 3 ? 32 : 50);
      r1.push(Math.max(1, Math.floor(baseUnit * Math.pow(M, exp))));
    }

    const r2 = [];
    for (let i = 0; i < L; i++) {
      const exp = Math.min(L + i, M === 3 ? 32 : 50);
      const fromUnit = Math.max(1, Math.floor(baseUnit * Math.pow(M, exp)));
      const minStep = (i === 0 ? r1[L - 1] : r2[i - 1]) * M;
      r2.push(Number.isFinite(minStep) ? Math.max(fromUnit, minStep) : fromUnit);
    }

    const r1Sum = r1.reduce((a, b) => a + b, 0);
    const r2Sum = r2.reduce((a, b) => a + b, 0);
    return { r1, r2, r1Sum, r2Sum, total: r1Sum + r2Sum };
  }

  function resetCyclePool() {
    const bal = Math.max(0, Number(state.balance) || 0);
    const pool = +((bal * cfg.playPct) / 100).toFixed(2);
    const plan = buildTwoRoundSchedule(pool, cfg.levels, cfg.mult);
    state.sessionPool = pool;
    state.r1Plan = plan.r1;
    state.r2Plan = plan.r2;
    state.round = 1;
    state.level = 0;
    state.waitingVirtualWin = false;
  }

  function currentStake() {
    if (state.waitingVirtualWin) return 0;
    if (!state.r1Plan.length || !state.r2Plan.length) {
      const plan = buildTwoRoundSchedule(state.sessionPool, cfg.levels, cfg.mult);
      state.r1Plan = plan.r1;
      state.r2Plan = plan.r2;
    }
    const arr = state.round === 2 ? state.r2Plan : state.r1Plan;
    return arr[Math.min(state.level, arr.length - 1)] || 1;
  }

  /* ========================== DOM Scraper ========================== */
  function scrapeAllRows() {
    const scope = appScope();
    if (!scope) return [];
    const text = scope.innerText || '';
    const found = [];
    const seen = new Set();
    let m;
    ROW_RE.lastIndex = 0;

    while ((m = ROW_RE.exec(text)) !== null) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        found.push({
          period: m[1],
          num: parseInt(m[2], 10),
          size: m[3].toUpperCase() === 'BIG' ? 'B' : 'S',
        });
      }
    }

    found.sort((a, b) => {
      try { return BigInt(b.period) > BigInt(a.period) ? 1 : -1; }
      catch (e) { return b.period > a.period ? 1 : -1; }
    });

    return found; // newest first
  }

  function scrapeBalance() {
    const scope = appScope();
    if (!scope) return null;
    const els = scope.querySelectorAll('[class*="balance"], [class*="Balance"], [class*="Wallet"], #bal');
    for (let i = 0; i < els.length; i++) {
      if (els[i].closest('#as-root')) continue;
      const txt = els[i].innerText || '';
      const m = txt.match(BAL_RE);
      if (m) {
        const val = parseFloat(m[1].replace(/,/g, ''));
        if (!isNaN(val) && val >= 0) return val;
      }
    }
    const m = (scope.innerText || '').match(BAL_RE);
    if (m) {
      const val = parseFloat(m[1].replace(/,/g, ''));
      if (!isNaN(val) && val >= 0) return val;
    }
    return null;
  }

  function scrapeTimerSec() {
    const scope = appScope();
    if (scope) {
      const el = scope.querySelector('.TimeLeft__C-time, [class*="TimeLeft"], #timer');
      if (el && !el.closest('#as-root')) {
        const d = (el.innerText || '').replace(/[^\d]/g, '');
        if (d.length >= 4) {
          const mm = parseInt(d.slice(-4, -2), 10) || 0;
          const ss = parseInt(d.slice(-2), 10) || 0;
          const total = mm * 60 + ss;
          if (total >= 0 && total <= 300) return total;
        }
      }
    }
    return cfg.roundSec - (Math.floor(Date.now() / 1000) % cfg.roundSec);
  }

  /* ================= Dual-Anchor & Trend Core (Hidden) ================= */
  // Sliding anchor calculation over the 10 visible history rows (newestFirstRows):
  //   CH-A (Top):    singleDigit(row[1].num + lastDigit(row[0].period))
  //   CH-B (Bottom): singleDigit(row[1].num + lastDigit(row[9].period))
  function computeDualAnchor(newestFirstRows) {
    if (!newestFirstRows || newestFirstRows.length < 10) {
      return { ready: false, topPick: null, botPick: null };
    }
    const topStr = String(newestFirstRows[0].period).replace(/\D/g, '');
    const botStr = String(newestFirstRows[9].period).replace(/\D/g, '');
    if (!topStr || !botStr) {
      return { ready: false, topPick: null, botPick: null };
    }

    const secondNum = Number(newestFirstRows[1].num);
    const topLast = Number(topStr.slice(-1));
    const botLast = Number(botStr.slice(-1));

    const topDigit = singleDigit(secondNum + topLast);
    const botDigit = singleDigit(secondNum + botLast);

    return {
      ready: true,
      topPick: topDigit >= 5 ? 'B' : 'S',
      botPick: botDigit >= 5 ? 'B' : 'S',
    };
  }

  // Instant startup bootstrap when 11+ rows are already visible in DOM
  function bootstrapChannel(allFound) {
    if (!allFound || allFound.length < 11) return false;
    const prevDual = computeDualAnchor(allFound.slice(1));
    if (!prevDual.ready) return false;
    const latestSize = allFound[0].size;
    const topHit = prevDual.topPick === latestSize;
    const botHit = prevDual.botPick === latestSize;

    if (topHit && botHit) {
      state.activeChannel = 'BOTH';
      state.channelWait = false;
      state.aMissCount = 0;
      state.bWaitCheck = false;
      state.waitStreak = 0;
      state.channelNote = 'Synced';
      return true;
    }
    if (topHit) {
      state.activeChannel = 'TOP';
      state.channelWait = false;
      state.aMissCount = 0;
      state.bWaitCheck = false;
      state.waitStreak = 0;
      state.channelNote = 'A-Lock';
      return true;
    }
    if (botHit) {
      state.activeChannel = 'BOT';
      state.channelWait = false;
      state.aMissCount = 0;
      state.bWaitCheck = false;
      state.waitStreak = 0;
      state.channelNote = 'B-Lock';
      return true;
    }
    return false;
  }

  function pickTrendTieBreaker(topPick, botPick, trendPick) {
    if (trendPick && trendPick === botPick && trendPick !== topPick) return 'BOT';
    return 'TOP';
  }

  // Updated Channel State Machine:
  // - CH-A (TOP): 1 loss -> retry next level straight on CH-A (no wait). 2nd consecutive loss -> switch to B if hit, else max 1R re-sync.
  // - CH-B (BOT): 1 loss -> WAIT 1 round checking CH-B; if CH-B wins on that wait round -> resume CH-B! Else switch to A if hit, or auto-sync (no multi-round freeze).
  // - BOTH: splits to whichever hit; if neither hit, retries CH-A directly once.
  function updateChannelAfterResult(topPick, botPick, actualSize, wasBWait, trendPick) {
    if (!topPick || !botPick || !actualSize) return;
    const topHit = topPick === actualSize;
    const botHit = botPick === actualSize;

    // 1. Finishing the 1-round WAIT on Channel B after a B loss
    if (wasBWait) {
      state.bWaitCheck = false;
      if (botHit) {
        state.activeChannel = 'BOT';
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = 'B-Lock';
        showToast('B hit on wait — Resuming B');
        return;
      }
      if (topHit) {
        state.activeChannel = 'TOP';
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = 'A-Lock';
        showToast('B missed — Switched to A');
        return;
      }
      const nextCh = pickTrendTieBreaker(topPick, botPick, trendPick);
      state.activeChannel = nextCh;
      state.channelWait = false;
      state.aMissCount = 0;
      state.waitStreak = 0;
      state.channelNote = nextCh === 'BOT' ? 'Auto-B' : 'Auto-A';
      showToast(`Auto-sync → ${nextCh === 'BOT' ? 'CH-B' : 'CH-A'}`);
      return;
    }

    // 2. General sync wait (capped at max 1 round so bot never stalls)
    if (state.channelWait || !state.activeChannel) {
      if (topHit && botHit) {
        state.activeChannel = 'BOTH';
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = 'Synced';
      } else if (topHit) {
        state.activeChannel = 'TOP';
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = 'A-Lock';
      } else if (botHit) {
        state.activeChannel = 'BOT';
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = 'B-Lock';
      } else {
        const nextCh = pickTrendTieBreaker(topPick, botPick, trendPick);
        state.activeChannel = nextCh;
        state.channelWait = false;
        state.aMissCount = 0;
        state.waitStreak = 0;
        state.channelNote = nextCh === 'BOT' ? 'Auto-B' : 'Auto-A';
        showToast(`Fast-sync → ${nextCh === 'BOT' ? 'CH-B' : 'CH-A'}`);
      }
      return;
    }

    // 3. BOTH active
    if (state.activeChannel === 'BOTH') {
      state.waitStreak = 0;
      if (topHit && botHit) {
        state.activeChannel = 'BOTH';
        state.aMissCount = 0;
        state.channelNote = 'Synced';
      } else if (topHit) {
        state.activeChannel = 'TOP';
        state.aMissCount = 0;
        state.channelNote = 'A-Lock';
      } else if (botHit) {
        state.activeChannel = 'BOT';
        state.aMissCount = 0;
        state.channelNote = 'B-Lock';
      } else {
        // Retry CH-A once instead of going into long wait
        state.activeChannel = 'TOP';
        state.aMissCount = 1;
        state.channelWait = false;
        state.channelNote = 'A-Retry';
        showToast('Miss — Next lvl on CH-A');
      }
      return;
    }

    // 4. Channel A (TOP) active: 1 loss stays on CH-A directly for next level!
    if (state.activeChannel === 'TOP') {
      state.waitStreak = 0;
      if (topHit) {
        state.aMissCount = 0;
        state.channelWait = false;
        state.channelNote = 'A-Lock';
      } else if (state.aMissCount === 0) {
        state.aMissCount = 1;
        state.channelWait = false;
        state.channelNote = 'A-Retry';
        showToast('A miss — Next lvl on CH-A');
      } else {
        // 2 consecutive misses on CH-A
        state.aMissCount = 0;
        if (botHit) {
          state.activeChannel = 'BOT';
          state.channelWait = false;
          state.bWaitCheck = false;
          state.channelNote = 'B-Lock';
          showToast('2x A miss — Switched to B');
        } else {
          state.activeChannel = null;
          state.channelWait = true;
          state.waitStreak = 1;
          state.channelNote = 'Re-sync';
          showToast('Re-sync (1R wait)');
        }
      }
      return;
    }

    // 5. Channel B (BOT) active: 1 loss triggers 1-round WAIT checking B!
    if (state.activeChannel === 'BOT') {
      state.aMissCount = 0;
      if (botHit) {
        state.bWaitCheck = false;
        state.channelWait = false;
        state.waitStreak = 0;
        state.channelNote = 'B-Lock';
      } else {
        state.bWaitCheck = true;
        state.channelWait = true;
        state.waitStreak = 1;
        state.channelNote = 'B-WAIT';
        showToast('B miss — Wait 1R (check B)');
      }
    }
  }

  function getActiveAnchorPick() {
    if (!state.dualReady || state.channelWait || state.bWaitCheck || !state.activeChannel) return null;
    if (state.activeChannel === 'TOP') return state.topPick;
    if (state.activeChannel === 'BOT') return state.botPick;
    if (state.activeChannel === 'BOTH') {
      if (state.topPick === state.botPick) return state.topPick;
      return (state.trendPick && state.trendPick === state.botPick) ? state.botPick : state.topPick;
    }
    return null;
  }

  // 10-Period Trend Confirmation Engine
  function detectTrendSignal(newestFirstRows) {
    if (!newestFirstRows || newestFirstRows.length < 4) {
      return { pick: null, strong: false };
    }

    const h10 = newestFirstRows.slice(0, 10).reverse(); // oldest -> newest
    const seq = h10.map(x => x.size);
    const n = seq.length;
    const last = seq[n - 1];
    const prev1 = seq[n - 2];
    const opp = last === 'B' ? 'S' : 'B';

    let bScore = 0, sScore = 0;
    for (let i = 0; i < n; i++) {
      const w = i >= n - 5 ? 2 : 1;
      if (seq[i] === 'B') bScore += w;
      else sScore += w;
    }

    let flips = 0;
    for (let i = 1; i < n; i++) {
      if (seq[i] !== seq[i - 1]) flips++;
    }

    let tailStreak = 1;
    for (let i = n - 2; i >= 0; i--) {
      if (seq[i] === last) tailStreak++;
      else break;
    }

    const tail4 = n >= 4 ? seq.slice(-4).join('') : '';
    const tail5 = n >= 5 ? seq.slice(-5).join('') : '';
    const tail6 = n >= 6 ? seq.slice(-6).join('') : '';

    if (tailStreak >= 7) return { pick: opp, strong: true };
    if (tailStreak >= 3 && tailStreak <= 6) return { pick: last, strong: true };
    if (tail6 === 'BBSSBB') return { pick: 'S', strong: true };
    if (tail6 === 'SSBBSS') return { pick: 'B', strong: true };
    if (tail5 === 'BBSSB') return { pick: 'B', strong: true };
    if (tail5 === 'SSBBS') return { pick: 'S', strong: true };
    if (tail4 === 'BBSS') return { pick: 'S', strong: true };
    if (tail4 === 'SSBB') return { pick: 'B', strong: true };
    if (flips >= 6 && last !== prev1) return { pick: opp, strong: true };

    if (n >= 6) {
      const b1 = seq.slice(-6, -3).join('');
      const b2 = seq.slice(-3).join('');
      if (b1 === b2 && b1 !== 'BBB' && b1 !== 'SSS') {
        return { pick: b1[0], strong: true };
      }
    }

    if (bScore >= sScore + 3) return { pick: 'B', strong: true };
    if (sScore >= bScore + 3) return { pick: 'S', strong: true };

    const rec3B = seq.slice(-3).filter(x => x === 'B').length;
    return { pick: rec3B >= 2 ? 'B' : 'S', strong: false };
  }

  function updateConfirmDecision() {
    const anchorPick = getActiveAnchorPick();
    let pick = null;
    let source = state.bWaitCheck ? 'B-WAIT' : null;

    if (anchorPick) {
      const trendMatch = !!state.trendPick && state.trendPick === anchorPick;
      if (cfg.trendMode === 'confirm' && !trendMatch) {
        pick = null;
        source = 'T-WAIT';
      } else if (cfg.randFilter) {
        if (state.randStatus === 'done' && state.randPick === anchorPick) {
          pick = anchorPick;
          source = trendMatch ? 'TRIPLE' : 'MATCH';
        } else {
          pick = null;
          source = state.randStatus === 'done' ? 'R-WAIT' : null;
        }
      } else {
        pick = anchorPick;
        if (state.activeChannel === 'TOP' && state.aMissCount === 1) {
          source = 'A-RETRY';
        } else {
          source = trendMatch ? (state.trendStrong ? 'SYNC+' : 'SYNC') : 'LOCK';
        }
      }
    }

    state.confirmPick = pick;
    state.confirmSource = source;

    if (state.lastEval && state.lastEval.period === state.lastTargetPer) {
      state.lastEval.topPick = state.topPick;
      state.lastEval.botPick = state.botPick;
      state.lastEval.trendPick = state.trendPick;
      state.lastEval.randPick = state.randPick;
      state.lastEval.confirmPick = pick;
      state.lastEval.confirmSource = source;
      state.lastEval.isBWait = !!state.bWaitCheck;
    }
  }

  /* ================= Random Button Auto-Scan (5s Bubble Wait) ================= */
  function findRandomBtn() {
    const scope = appScope();
    if (!scope) return null;
    const exact = scope.querySelector('.Betting__C-multiple-l');
    if (exact && isVisible(exact)) return exact;

    const candidates = scope.querySelectorAll('div, button, span');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!isVisible(el)) continue;
      if ((el.innerText || '').trim().toLowerCase() === 'random') {
        return el;
      }
    }
    return null;
  }

  function findActivePopup() {
    const popups = document.querySelectorAll('.van-popup, [class*="Betting__Popup"], [class*="popup"]');
    for (let i = 0; i < popups.length; i++) {
      const p = popups[i];
      if (!isVisible(p)) continue;
      const txt = p.innerText || '';
      if (/Select\s*[0-9]/i.test(txt) || /Total\s+amount/i.test(txt) || /Cancel/i.test(txt)) {
        return p;
      }
    }
    return null;
  }

  function readSelectDigitFromPopup(popupEl) {
    if (popupEl) {
      const m = (popupEl.innerText || '').match(/\bSelect\s*([0-9])\b/i);
      if (m) return parseInt(m[1], 10);
    }
    const nodes = document.querySelectorAll('div, span, p');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!isVisible(el)) continue;
      const t = (el.innerText || '').trim();
      if (t.length <= 16) {
        const m = t.match(/^Select\s*([0-9])$/i);
        if (m) return parseInt(m[1], 10);
      }
    }
    return null;
  }

  function findCancelBtn(popupEl) {
    const searchRoot = popupEl || document;
    const direct = searchRoot.querySelector('.Betting__Popup-foot-c, [class*="foot-c"]');
    if (direct && isVisible(direct)) return direct;

    const btns = searchRoot.querySelectorAll('div, button, span');
    for (let i = 0; i < btns.length; i++) {
      const el = btns[i];
      if (!isVisible(el)) continue;
      if ((el.innerText || '').trim().toLowerCase() === 'cancel') return el;
    }
    return null;
  }

  async function closeGamePopup() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const pop = findActivePopup();
      if (!pop) return true;
      const cancelBtn = findCancelBtn(pop);
      if (cancelBtn) cancelBtn.click();
      else {
        const overlay = document.querySelector('.van-overlay');
        if (overlay && isVisible(overlay)) overlay.click();
      }
      await sleep(300);
    }
    return !findActivePopup();
  }

  async function triggerRandomCheck(targetPer, isManual) {
    if (!cfg.randFilter) return false;
    if (state.uiBusy || state.pendingBet) return false;
    if (!isManual && state.randPeriod === targetPer && (state.randStatus === 'checking' || state.randStatus === 'done' || state.randStatus === 'error')) {
      return false;
    }
    if (scrapeTimerSec() <= (isManual ? RAND_MANUAL_MIN_LEFT : RAND_MIN_SEC_LEFT)) {
      if (isManual) showToast('Low time');
      return false;
    }

    const randBtn = findRandomBtn();
    if (!randBtn) {
      if (isManual) showToast('Random button not found');
      return false;
    }

    state.uiBusy = true;
    state.randPeriod = targetPer;
    state.randStatus = 'checking';
    state.randCountdown = Math.ceil(RAND_BUBBLE_MS / 1000);
    state.randNum = null;
    state.randPick = null;
    state.confirmPick = null;
    state.confirmSource = null;
    renderUI();

    try {
      if (findActivePopup()) await closeGamePopup();
      randBtn.click();
      showToast('Scanning (5s)...');

      const bubbleStart = Date.now();
      while (true) {
        const spent = Date.now() - bubbleStart;
        if (spent >= RAND_BUBBLE_MS) break;
        const remSec = Math.ceil((RAND_BUBBLE_MS - spent) / 1000);
        if (state.randCountdown !== remSec) {
          state.randCountdown = remSec;
          renderUI();
        }
        await sleep(Math.min(200, RAND_BUBBLE_MS - spent));
        if (state.lastTargetPer && state.lastTargetPer !== targetPer) {
          await closeGamePopup();
          return false;
        }
      }

      state.randCountdown = 0;
      renderUI();

      let digit = null;
      let popEl = null;
      for (let i = 0; i < RAND_POLL_TRIES; i++) {
        if (state.lastTargetPer && state.lastTargetPer !== targetPer) {
          await closeGamePopup();
          return false;
        }
        popEl = findActivePopup();
        digit = readSelectDigitFromPopup(popEl);
        if (digit !== null) break;
        await sleep(200);
      }

      if (digit === null) {
        await closeGamePopup();
        state.randStatus = 'error';
        updateConfirmDecision();
        showToast('Scan failed — tap RAND');
        return false;
      }

      await sleep(260);
      await closeGamePopup();
      if (state.lastTargetPer && state.lastTargetPer !== targetPer) return false;

      state.randNum = digit;
      state.randPick = digit >= 5 ? 'B' : 'S';
      state.randStatus = 'done';
      updateConfirmDecision();

      if (state.confirmPick) {
        showToast(`${state.confirmSource}: ${state.confirmPick === 'B' ? 'BIG' : 'SMALL'}`);
      } else {
        showToast('Filtered — WAIT');
      }
      return true;
    } catch (e) {
      await closeGamePopup();
      state.randStatus = 'error';
      updateConfirmDecision();
      return false;
    } finally {
      state.randCountdown = 0;
      state.uiBusy = false;
      renderUI();
    }
  }

  /* ======================= Vue/Vant AutoClicker ======================= */
  async function executeRealBet(pickSize, amount, targetPeriod, isManual) {
    const label = pickSize === 'B' ? 'BIG' : 'SMALL';
    state.uiBusy = true;
    try {
      if (!isManual) {
        const leftNow = scrapeTimerSec();
        if (leftNow > 12) {
          const maxDelay = Math.min(5000, (leftNow - 9) * 1000);
          const waitMs = maxDelay > 2000 ? randMs(2000, maxDelay) : Math.max(500, maxDelay);
          showToast(`Wait ${(waitMs / 1000).toFixed(1)}s...`);
          await sleep(waitMs);
        }
        if (!state.running) return false;
      }

      if (!state.pendingBet || state.pendingBet.period !== targetPeriod) return false;
      if (scrapeTimerSec() <= CUTOFF_SEC) {
        showToast('Low time — skipped');
        return false;
      }

      if (findActivePopup()) await closeGamePopup();

      const scope = appScope();
      const sel = pickSize === 'B' ? '.Betting__C-foot-b, .bbig' : '.Betting__C-foot-s, .bsm';
      let betBtn = scope.querySelector(sel);
      if (!betBtn) {
        const all = scope.querySelectorAll('div, button');
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (!isVisible(el)) continue;
          if ((el.innerText || '').trim().toUpperCase() === label && el.offsetHeight > 12) {
            betBtn = el;
            break;
          }
        }
      }
      if (!betBtn) {
        showToast(`${label} button not found`);
        return false;
      }

      betBtn.click();
      await sleep(randMs(320, 620));

      const popup = findActivePopup() || scope;
      const inputs = popup.querySelectorAll('input.van-stepper__input, input[type="tel"], input[type="number"], input');
      let activeInput = null;
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i];
        if (!isVisible(inp) || inp.type === 'hidden') continue;
        activeInput = inp;
        break;
      }

      if (activeInput) {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        const cleanAmt = Math.max(1, Math.round(amount));
        if (desc && desc.set) desc.set.call(activeInput, cleanAmt);
        else activeInput.value = cleanAmt;
        activeInput.dispatchEvent(new Event('input', { bubbles: true }));
        activeInput.dispatchEvent(new Event('change', { bubbles: true }));
      }

      await sleep(randMs(320, 600));

      const btns = popup.querySelectorAll('.but-amount, .van-button--normal, button, div[class*="confirm"]');
      let confirmBtn = null;
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (!isVisible(b)) continue;
        const txt = (b.innerText || '').toLowerCase();
        if (txt.includes('total amount') || txt.includes('confirm') || b.classList.contains('but-amount')) {
          confirmBtn = b;
          break;
        }
      }

      if (confirmBtn) {
        confirmBtn.click();
        showToast(`R${state.round} Bet ₹${fmt(amount)} · ${label}`);
        return true;
      }

      showToast('Confirm button not found');
      await closeGamePopup();
      return false;
    } catch (e) {
      return false;
    } finally {
      state.uiBusy = false;
    }
  }

  function placeBet(targetPeriod, pick, isManual) {
    if (state.uiBusy) return;
    if (!pick) {
      if (isManual) showToast('No signal — WAIT');
      return;
    }
    if (state.waitingVirtualWin) {
      if (isManual) showToast('Waiting for 1 win');
      return;
    }

    if (state.round === 1 && state.level === 0) {
      if (cfg.realMode) {
        const liveBal = scrapeBalance();
        if (liveBal !== null) state.balance = liveBal;
      }
      resetCyclePool();
    }

    const stake = currentStake();
    if (stake <= 0) return;
    if ((!cfg.realMode || state.balance > 0) && stake > state.balance) {
      stopBot(`Balance low (need ₹${fmt(stake)})`);
      return;
    }

    const betObj = {
      period: targetPeriod,
      pick,
      topPick: state.topPick,
      botPick: state.botPick,
      trendPick: state.trendPick,
      randPick: state.randPick,
      confirmSource: state.confirmSource || 'SYNC',
      stake,
      real: cfg.realMode,
      round: state.round,
      level: state.level,
    };
    state.pendingBet = betObj;

    if (cfg.realMode) {
      executeRealBet(pick, stake, targetPeriod, isManual).then(ok => {
        if (!ok && state.pendingBet === betObj) {
          state.pendingBet = null;
          renderUI();
        }
      });
    } else {
      state.balance = +(state.balance - stake).toFixed(2);
      showToast(`SIM R${betObj.round} ₹${fmt(stake)} · ${pick === 'B' ? 'BIG' : 'SMALL'}`);
    }
    renderUI();
  }

  function startBot() {
    if (state.running) return;
    if (state.round === 1 && state.level === 0 && !state.waitingVirtualWin) {
      resetCyclePool();
    }
    state.running = true;
    if (state.lastEval && state.lastEval.period === state.lastTargetPer) {
      state.lastEval.isVirtualWait = !!state.waitingVirtualWin;
    }
    keepAwake(true);
    showToast(cfg.realMode ? 'Auto Bot ON (REAL)' : 'Auto Bot ON (SIM)');
    renderUI();
  }

  function stopBot(reason) {
    state.running = false;
    keepAwake(false);
    if (reason) showToast(reason);
    renderUI();
  }

  /* ========================== Toast Helper ========================== */
  function showToast(msg) {
    const t = document.getElementById('nx-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(t._tid);
    t._tid = setTimeout(() => t.classList.remove('on'), 2300);
  }

  /* ======================= 3D Premium Console UI ======================= */
  function injectStyles() {
    if (document.getElementById('nx-3d-style')) return;
    const style = document.createElement('style');
    style.id = 'nx-3d-style';
    style.textContent = `
      @keyframes nxFloat {
        0%, 100% { transform: translateY(0px) rotateX(0deg); }
        50% { transform: translateY(-4px) rotateX(4deg); }
      }
      @keyframes nxPulseShadow {
        0%, 100% { transform: scale(1); opacity: 0.55; }
        50% { transform: scale(0.84); opacity: 0.3; }
      }
      @keyframes nxLed {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.35; }
      }
      @keyframes nxSheen {
        0% { transform: translateX(-140%) skewX(-22deg); }
        100% { transform: translateX(260%) skewX(-22deg); }
      }

      #as-root, #as-root * {
        box-sizing: border-box !important;
        font-family: 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif !important;
      }

      #as-root {
        position: fixed !important;
        top: 56px;
        right: 8px;
        width: 266px !important;
        max-height: 85vh;
        overflow-y: auto;
        overflow-x: hidden;
        z-index: 999999 !important;
        user-select: none;
        -webkit-user-select: none;
        background: transparent !important;
        border: none !important;
        padding: 0 2px 8px 2px !important;
        perspective: 920px;
        scrollbar-width: thin;
        scrollbar-color: #334155 transparent;
      }
      #as-root::-webkit-scrollbar { width: 3px; }
      #as-root::-webkit-scrollbar-thumb { background: #475569; border-radius: 6px; }
      #as-root.as-hidden { display: none !important; }

      /* Minimized 3D Floating Orb */
      #as-root.nx-min {
        width: 50px !important;
        height: 50px !important;
        padding: 0 !important;
        overflow: visible !important;
      }
      #as-root.nx-min .nx-chassis { display: none !important; }
      #as-root:not(.nx-min) .nx-mini-orb { display: none !important; }

      .nx-mini-orb {
        position: relative; width: 46px; height: 46px; border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        font-size: 20px; font-weight: 900; color: #fff; cursor: pointer; touch-action: none;
        text-shadow: 0 2px 4px rgba(0,0,0,0.65);
        background: radial-gradient(circle at 32% 28%, #fde68a 0%, #f59e0b 32%, #92400e 76%, #291505 100%);
        box-shadow: 0 8px 18px rgba(0,0,0,0.72), 0 0 18px rgba(245,158,11,0.5), inset 0 2px 4px rgba(255,255,255,0.55), inset 0 -5px 8px rgba(0,0,0,0.45);
        border: 1.5px solid rgba(255,255,255,0.35);
      }
      .nx-mini-orb.small {
        background: radial-gradient(circle at 32% 28%, #e0f2fe 0%, #38bdf8 30%, #0369a1 76%, #062136 100%);
        box-shadow: 0 8px 18px rgba(0,0,0,0.72), 0 0 18px rgba(56,189,248,0.55), inset 0 2px 4px rgba(255,255,255,0.6), inset 0 -5px 8px rgba(0,0,0,0.45);
      }
      .nx-mini-orb.wait {
        background: radial-gradient(circle at 32% 28%, #fef3c7 0%, #d97706 38%, #451a03 82%, #1c0c02 100%);
        box-shadow: 0 8px 18px rgba(0,0,0,0.72), 0 0 16px rgba(251,191,36,0.5), inset 0 2px 4px rgba(255,255,255,0.45), inset 0 -5px 8px rgba(0,0,0,0.5);
      }
      .nx-mini-orb.idle {
        background: radial-gradient(circle at 32% 28%, #94a3b8 0%, #334155 48%, #0f172a 90%);
        box-shadow: 0 8px 18px rgba(0,0,0,0.72), inset 0 2px 4px rgba(255,255,255,0.35);
      }
      .nx-mini-orb::after {
        content: ''; position: absolute; top: 6px; left: 9px; width: 14px; height: 8px; border-radius: 50%;
        background: rgba(255,255,255,0.55); filter: blur(1px); transform: rotate(-28deg); pointer-events: none;
      }

      /* Main 3D Extruded Hardware Chassis */
      .nx-chassis {
        position: relative; border-radius: 18px;
        background: linear-gradient(155deg, #202b42 0%, #101727 42%, #090e1a 100%);
        border-top: 1.5px solid rgba(255,255,255,0.28);
        border-left: 1px solid rgba(255,255,255,0.16);
        border-right: 1px solid rgba(0,0,0,0.65);
        border-bottom: 5px solid #04070e;
        box-shadow: 0 16px 32px rgba(0,0,0,0.82), 0 5px 0 #0a0f1d, 0 0 26px rgba(245,158,11,0.14), inset 0 1px 0 rgba(255,255,255,0.2), inset 0 -3px 8px rgba(0,0,0,0.55);
        transform: rotateX(1.5deg); overflow: hidden; color: #f8fafc;
      }

      /* Header */
      .nx-head {
        position: relative; display: flex; align-items: center; gap: 6px; padding: 7px 9px;
        background: linear-gradient(180deg, #273452 0%, #151e33 55%, #0d1424 100%);
        border-bottom: 1.5px solid rgba(245,158,11,0.38);
        box-shadow: 0 3px 10px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.24);
        cursor: move; touch-action: none; overflow: hidden;
      }
      .nx-head::after {
        content: ''; position: absolute; top: 0; left: 0; width: 42%; height: 100%;
        background: linear-gradient(90deg, transparent, rgba(255,255,255,0.14), transparent);
        animation: nxSheen 5.5s ease-in-out infinite; pointer-events: none;
      }
      .nx-gem {
        width: 21px; height: 21px; border-radius: 7px; display: flex; align-items: center; justify-content: center;
        font-size: 11px; font-weight: 900; color: #1c1002;
        background: linear-gradient(145deg, #fef08a 0%, #f59e0b 55%, #b45309 100%);
        box-shadow: 0 2px 6px rgba(0,0,0,0.55), inset 0 1px 1px rgba(255,255,255,0.7);
        transform: rotate(-4deg);
      }
      .nx-brand { flex: 1; line-height: 1.1; }
      .nx-brand b {
        display: block; font-size: 11px; font-weight: 900; letter-spacing: 0.8px;
        background: linear-gradient(180deg, #fff7d6 0%, #fbbf24 100%);
        -webkit-background-clip: text; -webkit-text-fill-color: transparent;
      }
      .nx-brand small {
        display: flex; align-items: center; gap: 4px;
        font-size: 7.2px; letter-spacing: 0.7px; color: #94a3b8; font-weight: 700;
      }
      .nx-led { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: #64748b; }
      .nx-led.on { background: #10b981; box-shadow: 0 0 8px #10b981; animation: nxLed 1.4s infinite; }
      .nx-led.hold { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; animation: nxLed 1s infinite; }

      .nx-mode {
        padding: 3px 7px; border-radius: 99px; font-size: 8.2px; font-weight: 900;
        cursor: pointer; border: 1px solid rgba(255,255,255,0.22);
        box-shadow: 0 2px 0 rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,255,255,0.35);
      }
      .nx-mode.real { background: linear-gradient(180deg, #f87171 0%, #dc2626 100%); color: #fff; }
      .nx-mode.sim { background: linear-gradient(180deg, #475569 0%, #1e293b 100%); color: #e2e8f0; }

      .nx-minbtn {
        width: 22px; height: 22px; border: 1px solid rgba(255,255,255,0.18); border-radius: 7px;
        background: linear-gradient(180deg, #334155 0%, #0f172a 100%); color: #e2e8f0;
        font-size: 13px; font-weight: 900; line-height: 1; cursor: pointer;
        box-shadow: 0 2px 0 #020617, inset 0 1px 0 rgba(255,255,255,0.25);
      }

      .nx-body { padding: 7px 9px 9px 9px; }

      /* Meta */
      .nx-meta {
        display: flex; align-items: center; justify-content: space-between;
        padding: 4px 8px; border-radius: 8px;
        background: linear-gradient(180deg, #060a14 0%, #0d1424 100%);
        border: 1px solid rgba(255,255,255,0.08);
        box-shadow: inset 0 2px 5px rgba(0,0,0,0.75);
        font-size: 9px; color: #94a3b8; margin-bottom: 6px;
      }
      .nx-meta b { color: #f8fafc; font-weight: 800; }
      .nx-clock { color: #38bdf8 !important; font-variant-numeric: tabular-nums; }

      /* Signal Strip (3 boxes normally, 4 when RAND FILTER is ON) */
      .nx-inputs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; margin-bottom: 6px; }
      .nx-inputs.four { grid-template-columns: repeat(4, 1fr); }
      .nx-inputs:not(.four) #nx-rnd-box { display: none; }
      .nx-dbox {
        padding: 4px 2px; border-radius: 8px; text-align: center;
        background: linear-gradient(180deg, #162036 0%, #0b111e 100%);
        border: 1px solid rgba(255,255,255,0.12);
        box-shadow: 0 2px 0 #020617, inset 0 1px 0 rgba(255,255,255,0.14);
        transition: border-color 0.2s, box-shadow 0.2s;
      }
      .nx-dbox.locked {
        border-color: rgba(251,191,36,0.78);
        box-shadow: 0 2px 0 #78350f, 0 0 8px rgba(251,191,36,0.3), inset 0 1px 0 rgba(254,243,199,0.25);
      }
      .nx-dbox.agree {
        border-color: rgba(16,185,129,0.82);
        box-shadow: 0 2px 0 #064e3b, 0 0 8px rgba(16,185,129,0.35), inset 0 1px 0 rgba(167,243,208,0.28);
      }
      .nx-dbox.retry {
        border-color: rgba(249,115,22,0.85);
        box-shadow: 0 2px 0 #7c2d12, 0 0 8px rgba(249,115,22,0.35), inset 0 1px 0 rgba(254,215,170,0.25);
      }
      .nx-dbox.rand-btn { cursor: pointer; }
      .nx-dbox small { display: block; font-size: 6.5px; font-weight: 800; letter-spacing: 0.45px; color: #94a3b8; }
      .nx-dbox b { display: block; font-size: 8.8px; font-weight: 900; color: #cbd5e1; white-space: nowrap; margin-top: 1px; }
      .nx-dbox b.B { color: #fbbf24; }
      .nx-dbox b.S { color: #38bdf8; }
      .nx-dbox b.chk { color: #fde68a; font-size: 7.8px; }
      .nx-dbox b.off { color: #64748b; }

      /* Confirm 3D Chamber */
      .nx-chamber {
        display: flex; align-items: center; gap: 11px; padding: 9px 10px; border-radius: 13px;
        background: radial-gradient(circle at 22% 50%, rgba(245,158,11,0.12) 0%, transparent 55%), linear-gradient(180deg, #050811 0%, #0c1322 50%, #070b16 100%);
        border-top: 1px solid rgba(0,0,0,0.85); border-bottom: 1px solid rgba(255,255,255,0.14);
        box-shadow: inset 0 6px 14px rgba(0,0,0,0.85), 0 1px 0 rgba(255,255,255,0.08);
        margin-bottom: 6px;
      }
      .nx-chamber.small { background: radial-gradient(circle at 22% 50%, rgba(56,189,248,0.14) 0%, transparent 55%), linear-gradient(180deg, #050811 0%, #0c1322 50%, #070b16 100%); }
      .nx-chamber.hold { background: radial-gradient(circle at 22% 50%, rgba(251,191,36,0.14) 0%, transparent 55%), linear-gradient(180deg, #050811 0%, #14120a 50%, #070b16 100%); }
      .nx-chamber.triple { border-color: rgba(16,185,129,0.55); box-shadow: inset 0 6px 14px rgba(0,0,0,0.85), 0 0 14px rgba(16,185,129,0.24); }
      .nx-orb-stage { width: 52px; height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; flex-shrink: 0; }
      .nx-orb {
        position: relative; width: 46px; height: 46px; border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        font-size: 20px; font-weight: 900; color: #fff; text-shadow: 0 2px 5px rgba(0,0,0,0.65);
        animation: nxFloat 3s ease-in-out infinite;
        background: radial-gradient(circle at 32% 26%, #fef9c3 0%, #fbbf24 26%, #b45309 68%, #361803 100%);
        box-shadow: 0 0 18px rgba(245,158,11,0.52), inset 0 3px 6px rgba(255,255,255,0.65), inset 0 -7px 10px rgba(0,0,0,0.5);
        border: 1px solid rgba(255,255,255,0.35);
      }
      .nx-orb.small {
        background: radial-gradient(circle at 32% 26%, #e0f2fe 0%, #38bdf8 26%, #0284c7 68%, #042138 100%);
        box-shadow: 0 0 18px rgba(56,189,248,0.55), inset 0 3px 6px rgba(255,255,255,0.68), inset 0 -7px 10px rgba(0,0,0,0.5);
      }
      .nx-orb.wait {
        background: radial-gradient(circle at 32% 26%, #fef3c7 0%, #f59e0b 32%, #78350f 74%, #260f02 100%);
        box-shadow: 0 0 16px rgba(245,158,11,0.45), inset 0 3px 5px rgba(255,255,255,0.5), inset 0 -7px 10px rgba(0,0,0,0.55);
      }
      .nx-orb.idle {
        background: radial-gradient(circle at 32% 26%, #94a3b8 0%, #334155 45%, #0f172a 88%);
        box-shadow: 0 0 10px rgba(148,163,184,0.28), inset 0 3px 5px rgba(255,255,255,0.35), inset 0 -6px 9px rgba(0,0,0,0.55);
      }
      .nx-orb::after {
        content: ''; position: absolute; top: 5px; left: 9px; width: 15px; height: 8px;
        border-radius: 50%; background: rgba(255,255,255,0.62); filter: blur(1px); transform: rotate(-28deg);
      }
      .nx-orb-shadow {
        width: 32px; height: 5px; margin-top: 3px; border-radius: 50%;
        background: radial-gradient(ellipse, rgba(245,158,11,0.55) 0%, transparent 72%);
        animation: nxPulseShadow 3s ease-in-out infinite;
      }
      .nx-orb-shadow.small { background: radial-gradient(ellipse, rgba(56,189,248,0.55) 0%, transparent 72%); }
      .nx-orb-shadow.idle { background: radial-gradient(ellipse, rgba(148,163,184,0.32) 0%, transparent 72%); }

      .nx-sig-info { flex: 1; min-width: 0; }
      .nx-sig-tag {
        display: inline-block; padding: 2px 6px; border-radius: 99px;
        font-size: 7.2px; font-weight: 800; letter-spacing: 0.6px; margin-bottom: 2px;
        background: rgba(16,185,129,0.18); color: #34d399; border: 1px solid rgba(16,185,129,0.5);
      }
      .nx-sig-tag.triple { background: linear-gradient(90deg, rgba(16,185,129,0.28), rgba(251,191,36,0.25)); color: #6ee7b7; border-color: #34d399; }
      .nx-sig-tag.retry { background: rgba(249,115,22,0.22); color: #fdba74; border-color: rgba(249,115,22,0.6); }
      .nx-sig-tag.hold { background: rgba(245,158,11,0.2); color: #fbbf24; border-color: rgba(245,158,11,0.55); }
      .nx-sig-tag.sync { background: rgba(148,163,184,0.16); color: #cbd5e1; border-color: rgba(148,163,184,0.35); }
      .nx-sig-word {
        font-size: 22px; font-weight: 900; line-height: 1.05; letter-spacing: 0.8px; color: #fbbf24;
        text-shadow: 0 2px 0 rgba(120,53,15,0.85), 0 0 12px rgba(245,158,11,0.4);
      }
      .nx-sig-word.small { color: #38bdf8; text-shadow: 0 2px 0 rgba(7,89,133,0.85), 0 0 12px rgba(56,189,248,0.4); }
      .nx-sig-word.idle { color: #f59e0b; font-size: 19px; text-shadow: 0 0 10px rgba(245,158,11,0.3); }
      .nx-sig-sub { font-size: 8.2px; color: #94a3b8; margin-top: 2px; font-weight: 600; }

      /* Progress Bar */
      .nx-bar { height: 4px; border-radius: 99px; background: #060a14; box-shadow: inset 0 1px 3px rgba(0,0,0,0.9); overflow: hidden; margin-bottom: 6px; }
      .nx-bar i { display: block; height: 100%; width: 0%; border-radius: 99px; background: linear-gradient(90deg, #0ea5e9, #fbbf24); box-shadow: 0 0 8px rgba(251,191,36,0.6); transition: width 0.5s linear; }

      /* Round + Dynamic Level LED Rail */
      .nx-rail { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; margin-bottom: 6px; }
      .nx-rbadge {
        padding: 0 6px; height: 17px; border-radius: 5px; display: flex; align-items: center; justify-content: center;
        font-size: 7.8px; font-weight: 900; letter-spacing: 0.4px;
        background: rgba(16,185,129,0.2); border: 1px solid rgba(16,185,129,0.55); color: #6ee7b7;
      }
      .nx-rbadge.r2 { background: rgba(245,158,11,0.24); border-color: rgba(245,158,11,0.7); color: #fde68a; }
      .nx-node {
        flex: 1 0 14%; min-width: 22px; height: 17px; border-radius: 5px;
        display: flex; align-items: center; justify-content: center;
        font-size: 8px; font-weight: 900; color: #64748b;
        background: linear-gradient(180deg, #162036 0%, #0b111e 100%);
        border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 1.5px 0 #020617;
      }
      .nx-node.done { color: #f87171; background: linear-gradient(180deg, #3b1219 0%, #1c090d 100%); border-color: rgba(239,68,68,0.45); }
      .nx-node.active {
        color: #052e16; background: linear-gradient(180deg, #6ee7b7 0%, #10b981 100%);
        border-color: #a7f3d0; box-shadow: 0 1.5px 0 #064e3b, 0 0 8px rgba(16,185,129,0.55);
      }
      .nx-node.active.r2-act {
        color: #291505; background: linear-gradient(180deg, #fde68a 0%, #f59e0b 100%);
        border-color: #fef3c7; box-shadow: 0 1.5px 0 #78350f, 0 0 8px rgba(245,158,11,0.65);
      }
      .nx-node.waiting {
        color: #fde68a; border-color: rgba(245,158,11,0.6);
        background: linear-gradient(180deg, #451a03 0%, #1c0c02 100%);
      }

      /* Stats */
      .nx-stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-bottom: 7px; }
      .nx-cube {
        padding: 4px 2px; border-radius: 8px; text-align: center;
        background: linear-gradient(180deg, #1b263d 0%, #0e1525 100%);
        border-top: 1px solid rgba(255,255,255,0.18); border-bottom: 2px solid #04070e;
        box-shadow: 0 3px 6px rgba(0,0,0,0.45);
      }
      .nx-cube small { display: block; font-size: 6.8px; color: #94a3b8; font-weight: 700; }
      .nx-cube b { font-size: 9px; font-weight: 800; color: #f8fafc; white-space: nowrap; }

      /* Buttons */
      .nx-btns { display: flex; gap: 4px; margin-bottom: 6px; }
      .nx-btn {
        flex: 1.25; height: 28px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.22);
        font-size: 9.2px; font-weight: 900; color: #fff; cursor: pointer;
        box-shadow: 0 3px 0 rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.38);
      }
      .nx-btn:active { transform: translateY(2px); box-shadow: 0 1px 0 rgba(0,0,0,0.72); }
      .nx-btn.start { background: linear-gradient(180deg, #34d399 0%, #059669 100%); color: #022c22; }
      .nx-btn.stop { background: linear-gradient(180deg, #f87171 0%, #dc2626 100%); }
      .nx-btn.once { flex: 0.72; background: linear-gradient(180deg, #0ea5e9 0%, #0369a1 100%); }
      .nx-btn.icon { flex: 0.36; background: linear-gradient(180deg, #334155 0%, #1e293b 100%); font-size: 11px; }
      .nx-btn.icon.on { border-color: #fbbf24; color: #fbbf24; }

      /* Drawers */
      .nx-drawer {
        display: none; padding: 7px; border-radius: 10px;
        background: linear-gradient(180deg, #0b1120 0%, #070b14 100%);
        border: 1px solid rgba(245,158,11,0.38);
        box-shadow: inset 0 3px 8px rgba(0,0,0,0.8); margin-bottom: 6px;
      }
      .nx-drawer.open { display: block; }
      .nx-cfg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-bottom: 6px; }
      .nx-drawer label { display: block; font-size: 7.2px; font-weight: 800; color: #94a3b8; margin-bottom: 2px; }
      .nx-drawer input, .nx-drawer select {
        width: 100%; padding: 4px 6px; border-radius: 6px;
        border: 1px solid #334155; background: #060a14; color: #f8fafc;
        font-size: 9.8px; font-weight: 700;
      }
      .nx-plan {
        font-size: 7.6px; line-height: 1.42; color: #a7f3d0;
        background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.28);
        border-radius: 6px; padding: 4px 6px; margin-bottom: 6px;
        max-height: 68px; overflow-y: auto;
      }
      .nx-plan .warn { color: #fbbf24; font-weight: 800; }

      /* Game List Items */
      .nx-glist { max-height: 105px; overflow-y: auto; margin-bottom: 6px; display: flex; flex-direction: column; gap: 4px; }
      .nx-gitem {
        display: flex; align-items: center; gap: 5px; padding: 4px 6px; border-radius: 7px;
        background: #0d1526; border: 1px solid rgba(255,255,255,0.1);
      }
      .nx-gitem.cur { border-color: #10b981; background: rgba(16,185,129,0.12); }
      .nx-ginfo { flex: 1; min-width: 0; line-height: 1.2; }
      .nx-ginfo b { display: block; font-size: 9px; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .nx-ginfo small { display: block; font-size: 7.2px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .nx-gopen { padding: 3px 6px; border-radius: 5px; border: none; font-size: 8px; font-weight: 900; background: #0284c7; color: #fff; cursor: pointer; }
      .nx-gdel { padding: 3px 5px; border-radius: 5px; border: none; font-size: 9px; font-weight: 900; background: #7f1d1d; color: #fca5a5; cursor: pointer; }

      /* 200-Period History */
      .nx-hist-bar {
        display: flex; align-items: center; justify-content: space-between;
        padding: 3px 2px; border-top: 1px solid rgba(255,255,255,0.1);
        font-size: 8.2px; color: #94a3b8; font-weight: 700;
      }
      .nx-hist-toggle { color: #fbbf24; cursor: pointer; font-weight: 800; }
      .nx-tbl-wrap {
        max-height: 108px; overflow-y: auto; border-radius: 9px;
        background: #050811; border: 1px solid rgba(255,255,255,0.09);
        box-shadow: inset 0 3px 8px rgba(0,0,0,0.85); margin-top: 3px;
      }
      .nx-tbl { width: 100%; border-collapse: collapse; font-size: 7.8px; text-align: center; }
      .nx-tbl th {
        position: sticky; top: 0; background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
        color: #fbbf24; padding: 4px 1px; font-weight: 800; border-bottom: 1px solid #334155; z-index: 1;
      }
      .nx-tbl td { padding: 3px 1px; border-bottom: 1px solid rgba(255,255,255,0.045); color: #cbd5e1; white-space: nowrap; }
      .nx-w { color: #34d399 !important; font-weight: 900; }
      .nx-l { color: #f87171 !important; font-weight: 900; }
      .nx-skip { color: #fbbf24 !important; font-weight: 800; }
      .nx-b { color: #fbbf24 !important; font-weight: 900; }
      .nx-s { color: #38bdf8 !important; font-weight: 900; }
      .nx-rtag { font-size: 6.2px; color: #fbbf24; margin-right: 2px; font-weight: 900; }

      /* Toast */
      #nx-toast {
        position: fixed; bottom: 72px; left: 50%; transform: translateX(-50%) translateY(8px);
        padding: 6px 14px; border-radius: 99px;
        background: linear-gradient(180deg, #1e293b 0%, #0b1120 100%);
        border: 1px solid rgba(245,158,11,0.7);
        box-shadow: 0 8px 20px rgba(0,0,0,0.75);
        color: #f8fafc; font-size: 10px; font-weight: 800;
        z-index: 1000000; opacity: 0; pointer-events: none; transition: opacity 0.22s, transform 0.22s;
      }
      #nx-toast.on { opacity: 1; transform: translateX(-50%) translateY(0); }
    `;
    document.head.appendChild(style);
  }

  function mountUI() {
    if (document.getElementById('as-root') || !document.body) return;
    injectStyles();

    const pos = lsGet(LS_POS, null);
    root = document.createElement('div');
    root.id = 'as-root';
    if (uiState.min) root.classList.add('nx-min');
    if (uiState.hidden) root.classList.add('as-hidden');
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      root.style.left = Math.max(0, Math.min(pos.x, window.innerWidth - 60)) + 'px';
      root.style.top = Math.max(0, Math.min(pos.y, window.innerHeight - 60)) + 'px';
      root.style.right = 'auto';
    }

    root.innerHTML = `
      <div class="nx-mini-orb idle" id="nx-mini-orb">–</div>
      <div class="nx-chassis">
        <div class="nx-head" id="nx-drag">
          <div class="nx-gem">A</div>
          <div class="nx-brand">
            <b>APEX 3D AI</b>
            <small><i class="nx-led" id="nx-led"></i><span id="nx-substat">STANDBY</span></small>
          </div>
          <span class="nx-mode ${cfg.realMode ? 'real' : 'sim'}" id="nx-mode">${cfg.realMode ? 'REAL' : 'SIM'}</span>
          <button class="nx-minbtn" id="nx-min">–</button>
        </div>

        <div class="nx-body">
          <div class="nx-meta">
            <span>ID <b id="nx-per">#----</b></span>
            <span>POOL <b id="nx-pool">₹0</b></span>
            <b class="nx-clock" id="nx-tm">00:30</b>
          </div>

          <div class="nx-inputs${cfg.randFilter ? ' four' : ''}" id="nx-inputs">
            <div class="nx-dbox" id="nx-cha-box">
              <small>CH-A</small>
              <b id="nx-cha-val">—</b>
            </div>
            <div class="nx-dbox" id="nx-chb-box">
              <small>CH-B</small>
              <b id="nx-chb-val">—</b>
            </div>
            <div class="nx-dbox" id="nx-tr-box">
              <small>TREND</small>
              <b id="nx-tr-val">—</b>
            </div>
            <div class="nx-dbox rand-btn" id="nx-rnd-box" title="Tap to scan (5s)">
              <small>RAND ↻</small>
              <b id="nx-rnd-val">—</b>
            </div>
          </div>

          <div class="nx-chamber" id="nx-chamber">
            <div class="nx-orb-stage">
              <div class="nx-orb idle" id="nx-orb">–</div>
              <div class="nx-orb-shadow idle" id="nx-orb-sh"></div>
            </div>
            <div class="nx-sig-info">
              <span class="nx-sig-tag sync" id="nx-tag">SYNCING</span>
              <div class="nx-sig-word idle" id="nx-word">WAIT</div>
              <div class="nx-sig-sub" id="nx-sigsub">Checking feed...</div>
            </div>
          </div>

          <div class="nx-bar"><i id="nx-progbar"></i></div>
          <div class="nx-rail" id="nx-rail"></div>

          <div class="nx-stats">
            <div class="nx-cube"><small>BAL</small><b id="nx-bal">₹0</b></div>
            <div class="nx-cube"><small>BET</small><b id="nx-bet">₹0</b></div>
            <div class="nx-cube"><small>P/L</small><b id="nx-pnl">+₹0</b></div>
            <div class="nx-cube"><small id="nx-step-lbl">R1</small><b id="nx-step">1/${cfg.levels}</b></div>
          </div>

          <div class="nx-btns">
            <button class="nx-btn start" id="nx-start">▶ START</button>
            <button class="nx-btn once" id="nx-once">ONCE</button>
            <button class="nx-btn icon" id="nx-gamesbtn" title="Games / URLs">🌐</button>
            <button class="nx-btn icon" id="nx-cfgbtn" title="Settings">⚙</button>
            <button class="nx-btn icon" id="nx-histbtn" title="History">📋</button>
          </div>

          <div class="nx-drawer" id="nx-games-drawer">
            <div class="nx-glist" id="nx-glist"></div>
            <div style="margin-bottom:4px;">
              <label>GAME NAME</label>
              <input type="text" id="nx-gname" placeholder="e.g. WinGo 1Min">
            </div>
            <div style="margin-bottom:5px;">
              <label>GAME URL</label>
              <input type="url" id="nx-gurl" placeholder="https://...">
            </div>
            <div style="display:flex;gap:4px;">
              <button class="nx-btn start" id="nx-gadd" style="height:24px;">+ ADD</button>
              <button class="nx-btn once" id="nx-gcur" style="height:24px;flex:1;">+ CURRENT</button>
            </div>
          </div>

          <div class="nx-drawer" id="nx-cfg">
            <div class="nx-cfg-grid">
              <div><label>PLAY AMT (%)</label><input type="number" id="nx-in-pct" min="1" max="100" value="${cfg.playPct}"></div>
              <div><label>LEVELS (PER RND)</label><input type="number" id="nx-in-lvl" min="1" max="25" value="${cfg.levels}"></div>
              <div>
                <label>MULTIPLIER</label>
                <select id="nx-in-mult">
                  <option value="2" ${cfg.mult === 2 ? 'selected' : ''}>2X</option>
                  <option value="3" ${cfg.mult === 3 ? 'selected' : ''}>3X</option>
                </select>
              </div>
              <div><label>TARGET ₹</label><input type="number" id="nx-in-target" min="10" value="${cfg.targetProfit}"></div>
              <div>
                <label>TREND GUARD</label>
                <select id="nx-in-tmode">
                  <option value="flex" ${cfg.trendMode === 'flex' ? 'selected' : ''}>FLEX (FAST)</option>
                  <option value="confirm" ${cfg.trendMode === 'confirm' ? 'selected' : ''}>STRICT</option>
                </select>
              </div>
              <div>
                <label>RAND FILTER</label>
                <select id="nx-in-rfilt">
                  <option value="false" ${!cfg.randFilter ? 'selected' : ''}>OFF</option>
                  <option value="true" ${cfg.randFilter ? 'selected' : ''}>ON (5s)</option>
                </select>
              </div>
              <div>
                <label>RAND SCAN</label>
                <select id="nx-in-rscan">
                  <option value="true" ${cfg.randAutoScan ? 'selected' : ''}>AUTO</option>
                  <option value="false" ${!cfg.randAutoScan ? 'selected' : ''}>MANUAL</option>
                </select>
              </div>
              <div>
                <label>ROUND LENGTH</label>
                <select id="nx-in-round">
                  <option value="30" ${cfg.roundSec === 30 ? 'selected' : ''}>30 SEC</option>
                  <option value="60" ${cfg.roundSec === 60 ? 'selected' : ''}>60 SEC</option>
                </select>
              </div>
            </div>
            <div class="nx-plan" id="nx-plan"></div>
            <div style="display:flex;gap:5px;">
              <button class="nx-btn start" id="nx-save" style="height:25px;">SAVE</button>
              <button class="nx-btn stop" id="nx-reset" style="height:25px;">RESET</button>
            </div>
          </div>

          <div class="nx-hist-bar">
            <span id="nx-wl">0W / 0L (0%)</span>
            <span id="nx-hcnt">0/${MAX_HISTORY}</span>
            <span class="nx-hist-toggle" id="nx-htoggle">${uiState.showHist ? 'HIDE ▲' : 'SHOW ▼'}</span>
          </div>

          <div class="nx-tbl-wrap" id="nx-twrap" style="display:${uiState.showHist ? 'block' : 'none'}">
            <table class="nx-tbl">
              <thead>
                <tr><th>PER</th><th>A/B/T</th><th>CFM</th><th>RES</th><th>BET</th><th>ST</th></tr>
              </thead>
              <tbody id="nx-tbody">
                <tr><td colspan="6" style="color:#64748b;padding:12px;">Waiting for round...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    if (!document.getElementById('nx-toast')) {
      const toast = document.createElement('div');
      toast.id = 'nx-toast';
      document.body.appendChild(toast);
    }

    resetCyclePool();
    bindEvents();
    makeDraggable();
    renderGames();
    updatePlanPreview();
    renderUI();
  }

  function renderGames() {
    const listEl = document.getElementById('nx-glist');
    if (!listEl) return;
    if (!games.length) {
      listEl.innerHTML = `<div style="font-size:8px;color:#64748b;text-align:center;padding:6px;">No saved games yet</div>`;
      return;
    }
    const curHref = window.location.href;
    listEl.innerHTML = games.map((g, idx) => {
      const isCur = curHref === g.url || curHref.startsWith(g.url);
      return `
        <div class="nx-gitem${isCur ? ' cur' : ''}">
          <div class="nx-ginfo">
            <b>${escapeHtml(g.name)}</b>
            <small>${escapeHtml(shortUrl(g.url))}</small>
          </div>
          <button class="nx-gopen" data-gopen="${idx}">${isCur ? 'LIVE' : 'OPEN'}</button>
          <button class="nx-gdel" data-gdel="${idx}">×</button>
        </div>
      `;
    }).join('');
  }

  function updatePlanPreview() {
    const el = document.getElementById('nx-plan');
    if (!el) return;
    const pct = Math.min(100, Math.max(1, Number(document.getElementById('nx-in-pct')?.value) || cfg.playPct));
    const mult = Number(document.getElementById('nx-in-mult')?.value) === 3 ? 3 : 2;
    const maxL = mult === 3 ? 16 : 25;
    const lvls = Math.min(maxL, Math.max(1, Math.floor(Number(document.getElementById('nx-in-lvl')?.value) || cfg.levels)));

    const pool = Math.round((state.balance * pct) / 100);
    const plan = buildTwoRoundSchedule(pool, lvls, mult);
    const needWarn = plan.total > state.balance ? ` <span class="warn">(Bal low)</span>` : '';
    el.innerHTML =
      `R1 (${pct}% = ₹${fmt(pool)}): ${plan.r1.map(x => '₹' + x).join(' · ')}<br>` +
      `R2 (after 1W): ${plan.r2.map(x => '₹' + x).join(' · ')}<br>` +
      `Total R1+R2: <b>₹${fmt(plan.total)}</b>${needWarn}`;
  }

  function bindEvents() {
    document.getElementById('nx-min').addEventListener('click', () => {
      uiState.min = true;
      lsSet(LS_UI, uiState);
      root.classList.add('nx-min');
    });

    document.getElementById('nx-mode').addEventListener('click', () => {
      cfg.realMode = !cfg.realMode;
      lsSet(LS_CFG, cfg);
      if (!cfg.realMode) state.balance = cfg.simBalance;
      else {
        const liveBal = scrapeBalance();
        if (liveBal !== null) state.balance = liveBal;
      }
      resetCyclePool();
      showToast(cfg.realMode ? 'REAL Mode ON' : 'SIM Mode ON');
      updatePlanPreview();
      renderUI();
    });

    document.getElementById('nx-rnd-box').addEventListener('click', () => {
      if (!cfg.randFilter) return;
      if (!state.lastTargetPer) return showToast('Waiting for game...');
      triggerRandomCheck(state.lastTargetPer, true);
    });

    document.getElementById('nx-start').addEventListener('click', () => {
      state.running ? stopBot('Auto Bot Stopped') : startBot();
    });

    document.getElementById('nx-once').addEventListener('click', () => {
      if (!state.lastTargetPer) return showToast('Syncing data...');
      if (state.pendingBet && state.pendingBet.period === state.lastTargetPer) {
        return showToast('Already placed');
      }
      if (state.waitingVirtualWin) return showToast('Waiting for 1 win');
      if (state.bWaitCheck) return showToast('Waiting 1R on CH-B');
      if (state.channelWait) return showToast('Syncing channel...');
      if (state.confirmPick) {
        placeBet(state.lastTargetPer, state.confirmPick, true);
        return;
      }
      if (cfg.randFilter && (state.randStatus !== 'done' || state.randPeriod !== state.lastTargetPer)) {
        triggerRandomCheck(state.lastTargetPer, true);
        return;
      }
      showToast('Waiting confirmation...');
    });

    document.getElementById('nx-gamesbtn').addEventListener('click', () => {
      showGames = !showGames;
      if (showGames) showSettings = false;
      document.getElementById('nx-games-drawer').classList.toggle('open', showGames);
      document.getElementById('nx-cfg').classList.remove('open');
      document.getElementById('nx-gamesbtn').classList.toggle('on', showGames);
      document.getElementById('nx-cfgbtn').classList.remove('on');
      if (showGames) renderGames();
    });

    document.getElementById('nx-cfgbtn').addEventListener('click', () => {
      showSettings = !showSettings;
      if (showSettings) showGames = false;
      document.getElementById('nx-cfg').classList.toggle('open', showSettings);
      document.getElementById('nx-games-drawer').classList.remove('open');
      document.getElementById('nx-cfgbtn').classList.toggle('on', showSettings);
      document.getElementById('nx-gamesbtn').classList.remove('on');
      if (showSettings) updatePlanPreview();
    });

    document.getElementById('nx-glist').addEventListener('click', e => {
      const openBtn = e.target.closest('[data-gopen]');
      if (openBtn) {
        const idx = Number(openBtn.dataset.gopen);
        const g = games[idx];
        if (g && g.url) {
          showToast(`Opening ${g.name}...`);
          window.location.href = g.url;
        }
        return;
      }
      const delBtn = e.target.closest('[data-gdel]');
      if (delBtn) {
        const idx = Number(delBtn.dataset.gdel);
        games.splice(idx, 1);
        lsSet(LS_GAMES, games);
        renderGames();
        showToast('Game removed');
      }
    });

    document.getElementById('nx-gadd').addEventListener('click', () => {
      const nameInp = document.getElementById('nx-gname');
      const urlInp = document.getElementById('nx-gurl');
      const url = normalizeUrl(urlInp.value);
      if (!url) return showToast('Enter valid URL');
      const name = (nameInp.value || '').trim() || `Game ${games.length + 1}`;
      games.push({ name, url });
      lsSet(LS_GAMES, games);
      nameInp.value = '';
      urlInp.value = '';
      renderGames();
      showToast(`Added: ${name}`);
    });

    document.getElementById('nx-gcur').addEventListener('click', () => {
      const url = window.location.href;
      if (games.some(g => g.url === url)) return showToast('Already saved');
      const nameInp = document.getElementById('nx-gname');
      const name = (nameInp.value || '').trim() || `Game ${games.length + 1}`;
      games.push({ name, url });
      lsSet(LS_GAMES, games);
      nameInp.value = '';
      renderGames();
      showToast(`Saved: ${name}`);
    });

    ['nx-in-pct', 'nx-in-lvl', 'nx-in-mult'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) {
        inp.addEventListener('input', updatePlanPreview);
        inp.addEventListener('change', updatePlanPreview);
      }
    });

    document.getElementById('nx-save').addEventListener('click', () => {
      cfg.playPct = Math.min(100, Math.max(1, Number(document.getElementById('nx-in-pct').value) || 5));
      cfg.mult = Number(document.getElementById('nx-in-mult').value) === 3 ? 3 : 2;
      const maxL = cfg.mult === 3 ? 16 : 25;
      cfg.levels = Math.min(maxL, Math.max(1, Math.floor(Number(document.getElementById('nx-in-lvl').value) || 4)));
      cfg.targetProfit = Math.max(10, Number(document.getElementById('nx-in-target').value) || 500);
      cfg.trendMode = document.getElementById('nx-in-tmode').value === 'confirm' ? 'confirm' : 'flex';
      cfg.randFilter = document.getElementById('nx-in-rfilt').value === 'true';
      cfg.randAutoScan = document.getElementById('nx-in-rscan').value === 'true';
      cfg.roundSec = Number(document.getElementById('nx-in-round').value) === 60 ? 60 : 30;
      lsSet(LS_CFG, cfg);
      resetCyclePool();
      updateConfirmDecision();
      showSettings = false;
      document.getElementById('nx-cfg').classList.remove('open');
      document.getElementById('nx-cfgbtn').classList.remove('on');
      showToast(`Saved (${cfg.trendMode.toUpperCase()} · ${cfg.playPct}% · ${cfg.levels}L)`);
      renderUI();
    });

    document.getElementById('nx-reset').addEventListener('click', () => {
      stopBot();
      state.pnl = 0;
      state.wins = 0;
      state.losses = 0;
      state.pendingBet = null;
      state.activeChannel = null;
      state.channelWait = true;
      state.aMissCount = 0;
      state.bWaitCheck = false;
      state.waitStreak = 0;
      state.channelNote = 'Syncing';
      state.historyLog = [];
      saveHistory();
      if (!cfg.realMode) state.balance = cfg.simBalance;
      resetCyclePool();
      showToast('Reset complete');
      renderUI();
    });

    const toggleHist = () => {
      uiState.showHist = !uiState.showHist;
      lsSet(LS_UI, uiState);
      document.getElementById('nx-twrap').style.display = uiState.showHist ? 'block' : 'none';
      document.getElementById('nx-htoggle').textContent = uiState.showHist ? 'HIDE ▲' : 'SHOW ▼';
    };
    document.getElementById('nx-histbtn').addEventListener('click', toggleHist);
    document.getElementById('nx-htoggle').addEventListener('click', toggleHist);
  }

  function makeDraggable() {
    const head = document.getElementById('nx-drag');
    const orb = document.getElementById('nx-mini-orb');
    let sx, sy, ox, oy, moved = false, active = false, fromOrb = false;

    const down = (e, isOrb) => {
      if (e.target.closest('button, .nx-mode')) return;
      active = true; moved = false; fromOrb = isOrb;
      sx = e.clientX; sy = e.clientY;
      const r = root.getBoundingClientRect();
      ox = r.left; oy = r.top;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
    };

    head.addEventListener('pointerdown', e => down(e, false));
    orb.addEventListener('pointerdown', e => down(e, true));

    window.addEventListener('pointermove', e => {
      if (!active) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) + Math.abs(dy) > 5) moved = true;
      if (!moved) return;
      const x = Math.min(Math.max(0, ox + dx), window.innerWidth - root.offsetWidth);
      const y = Math.min(Math.max(0, oy + dy), window.innerHeight - Math.min(root.offsetHeight, 50));
      root.style.left = x + 'px';
      root.style.top = y + 'px';
      root.style.right = 'auto';
    });

    const end = () => {
      if (!active) return;
      active = false;
      if (moved) {
        lsSet(LS_POS, { x: parseInt(root.style.left, 10) || 0, y: parseInt(root.style.top, 10) || 0 });
      } else if (fromOrb) {
        uiState.min = false;
        lsSet(LS_UI, uiState);
        root.classList.remove('nx-min');
      }
    };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }

  /* ============================ Render ============================ */
  function renderUI() {
    if (!root) return;

    const modeEl = document.getElementById('nx-mode');
    modeEl.textContent = cfg.realMode ? 'REAL' : 'SIM';
    modeEl.className = 'nx-mode ' + (cfg.realMode ? 'real' : 'sim');

    const inputsWrap = document.getElementById('nx-inputs');
    inputsWrap.classList.toggle('four', !!cfg.randFilter);

    const hasConfirm = !!state.confirmPick;
    const isWaitWin = state.waitingVirtualWin;
    const isBWait = state.bWaitCheck;
    const isSyncWait = state.channelWait && !isBWait;
    const isRetryA = hasConfirm && state.confirmSource === 'A-RETRY';
    const isWaitFilter = !hasConfirm && !state.channelWait && (state.confirmSource === 'T-WAIT' || state.confirmSource === 'R-WAIT');

    // LED Header Status
    const ledEl = document.getElementById('nx-led');
    const subStat = document.getElementById('nx-substat');
    if (state.running && (isWaitWin || isBWait || isSyncWait || isWaitFilter)) {
      ledEl.className = 'nx-led hold';
      subStat.textContent = isWaitWin ? 'WAIT 1 WIN' : (isBWait ? 'B-WAIT 1R' : (isSyncWait ? 'SYNC 1R' : 'HOLD'));
    } else if (state.running) {
      ledEl.className = 'nx-led on';
      subStat.textContent = state.round === 2 ? 'R2 ACTIVE' : (isRetryA ? 'A-RETRY' : 'LOCKED');
    } else {
      ledEl.className = 'nx-led';
      subStat.textContent = isWaitWin ? 'R2 HOLD' : (isBWait ? 'B-WAIT 1R' : (isSyncWait ? 'SYNC MODE' : 'STANDBY'));
    }

    // Channel A / Channel B / Trend / Optional Random Boxes
    const chaBox = document.getElementById('nx-cha-box');
    const chaVal = document.getElementById('nx-cha-val');
    if (state.dualReady && state.topPick) {
      chaVal.textContent = state.topPick === 'B' ? 'BIG' : 'SMALL';
      chaVal.className = state.topPick;
    } else {
      chaVal.textContent = '—';
      chaVal.className = 'off';
    }
    const chaLocked = !isSyncWait && !isBWait && (state.activeChannel === 'TOP' || state.activeChannel === 'BOTH');
    chaBox.classList.toggle('retry', isRetryA);
    chaBox.classList.toggle('locked', chaLocked && !isRetryA);
    chaBox.classList.toggle('agree', hasConfirm && !isRetryA && (state.activeChannel === 'TOP' || state.activeChannel === 'BOTH') && state.topPick === state.confirmPick);

    const chbBox = document.getElementById('nx-chb-box');
    const chbVal = document.getElementById('nx-chb-val');
    if (state.dualReady && state.botPick) {
      chbVal.textContent = state.botPick === 'B' ? 'BIG' : 'SMALL';
      chbVal.className = state.botPick;
    } else {
      chbVal.textContent = '—';
      chbVal.className = 'off';
    }
    chbBox.classList.toggle('locked', isBWait || (!isSyncWait && (state.activeChannel === 'BOT' || state.activeChannel === 'BOTH')));
    chbBox.classList.toggle('agree', hasConfirm && (state.activeChannel === 'BOT' || state.activeChannel === 'BOTH') && state.botPick === state.confirmPick);

    const trBox = document.getElementById('nx-tr-box');
    const trVal = document.getElementById('nx-tr-val');
    if (state.trendPick) {
      trVal.textContent = state.trendPick === 'B' ? 'BIG' : 'SMALL';
      trVal.className = state.trendPick;
    } else {
      trVal.textContent = '—';
      trVal.className = 'off';
    }
    trBox.classList.toggle('agree', hasConfirm && state.trendPick === state.confirmPick);

    const rndBox = document.getElementById('nx-rnd-box');
    const rndVal = document.getElementById('nx-rnd-val');
    if (state.randStatus === 'checking') {
      rndVal.textContent = state.randCountdown > 0 ? `${state.randCountdown}s` : 'READ';
      rndVal.className = 'chk';
    } else if (state.randStatus === 'done' && state.randPick) {
      rndVal.textContent = `${state.randPick}(${state.randNum})`;
      rndVal.className = state.randPick;
    } else if (state.randStatus === 'error') {
      rndVal.textContent = 'RETRY';
      rndVal.className = 'chk';
    } else {
      rndVal.textContent = cfg.randAutoScan ? 'WAIT' : 'TAP';
      rndVal.className = 'off';
    }
    rndBox.classList.toggle('agree', cfg.randFilter && hasConfirm && state.randStatus === 'done' && state.randPick === state.confirmPick);

    // Main 3D Chamber & Orb
    const chamber = document.getElementById('nx-chamber');
    const orb = document.getElementById('nx-orb');
    const orbSh = document.getElementById('nx-orb-sh');
    const miniOrb = document.getElementById('nx-mini-orb');
    const tag = document.getElementById('nx-tag');
    const word = document.getElementById('nx-word');
    const sub = document.getElementById('nx-sigsub');

    if (hasConfirm) {
      const isBig = state.confirmPick === 'B';
      const isStrong = state.confirmSource === 'SYNC+' || state.confirmSource === 'TRIPLE';

      if (isWaitWin) {
        chamber.className = 'nx-chamber hold';
        orb.className = 'nx-orb wait'; orb.textContent = 'W';
        orbSh.className = 'nx-orb-shadow';
        miniOrb.className = 'nx-mini-orb wait'; miniOrb.textContent = 'W';
        tag.className = 'nx-sig-tag hold'; tag.textContent = 'R2 · WAIT 1 WIN';
        word.className = 'nx-sig-word ' + (isBig ? '' : 'small'); word.textContent = isBig ? 'BIG' : 'SMALL';
        sub.textContent = 'Observing 1 win (no bet)';
      } else {
        chamber.className = 'nx-chamber' + (isBig ? '' : ' small') + (isStrong ? ' triple' : '');
        orb.className = 'nx-orb ' + (isBig ? '' : 'small'); orb.textContent = isBig ? 'B' : 'S';
        orbSh.className = 'nx-orb-shadow ' + (isBig ? '' : 'small');
        miniOrb.className = 'nx-mini-orb ' + (isBig ? '' : 'small'); miniOrb.textContent = isBig ? 'B' : 'S';
        if (isRetryA) {
          tag.className = 'nx-sig-tag retry';
          tag.textContent = `A-RETRY · R${state.round}`;
        } else {
          tag.className = 'nx-sig-tag' + (isStrong ? ' triple' : '');
          tag.textContent = isStrong ? `CONFIRMED · R${state.round}` : `READY · R${state.round}`;
        }
        word.className = 'nx-sig-word ' + (isBig ? '' : 'small'); word.textContent = isBig ? 'BIG' : 'SMALL';
        sub.textContent = state.pendingBet
          ? `Placed R${state.pendingBet.round} ₹${fmt(state.pendingBet.stake)}`
          : (isRetryA ? `Continue CH-A · ₹${fmt(currentStake())}` : `Stake R${state.round}: ₹${fmt(currentStake())}`);
      }
    } else if (isWaitWin) {
      chamber.className = 'nx-chamber hold';
      orb.className = 'nx-orb wait'; orb.textContent = 'W';
      orbSh.className = 'nx-orb-shadow';
      miniOrb.className = 'nx-mini-orb wait'; miniOrb.textContent = 'W';
      tag.className = 'nx-sig-tag hold'; tag.textContent = 'R2 · WAIT 1 WIN';
      word.className = 'nx-sig-word idle'; word.textContent = 'HOLD';
      sub.textContent = 'Waiting for 1 confirmed win';
    } else if (isBWait) {
      chamber.className = 'nx-chamber hold';
      orb.className = 'nx-orb wait'; orb.textContent = 'W';
      orbSh.className = 'nx-orb-shadow';
      miniOrb.className = 'nx-mini-orb wait'; miniOrb.textContent = 'W';
      tag.className = 'nx-sig-tag hold'; tag.textContent = 'CH-B · WAIT 1R';
      word.className = 'nx-sig-word idle'; word.textContent = 'WAIT';
      sub.textContent = 'Checking CH-B (no bet)';
    } else if (isSyncWait) {
      chamber.className = 'nx-chamber hold';
      orb.className = 'nx-orb wait'; orb.textContent = 'W';
      orbSh.className = 'nx-orb-shadow';
      miniOrb.className = 'nx-mini-orb wait'; miniOrb.textContent = 'W';
      tag.className = 'nx-sig-tag hold'; tag.textContent = state.channelNote.toUpperCase();
      word.className = 'nx-sig-word idle'; word.textContent = 'WAIT';
      sub.textContent = state.dualReady ? '1-round fast sync...' : 'Loading live history...';
    } else if (isWaitFilter) {
      chamber.className = 'nx-chamber hold';
      orb.className = 'nx-orb wait'; orb.textContent = 'W';
      orbSh.className = 'nx-orb-shadow';
      miniOrb.className = 'nx-mini-orb wait'; miniOrb.textContent = 'W';
      tag.className = 'nx-sig-tag hold'; tag.textContent = state.confirmSource === 'T-WAIT' ? 'TREND HOLD' : 'FILTER HOLD';
      word.className = 'nx-sig-word idle'; word.textContent = 'WAIT';
      sub.textContent = state.confirmSource === 'T-WAIT' ? 'Awaiting trend alignment' : 'Awaiting match';
    } else {
      chamber.className = 'nx-chamber';
      orb.className = 'nx-orb idle'; orb.textContent = '–';
      orbSh.className = 'nx-orb-shadow idle';
      miniOrb.className = 'nx-mini-orb idle'; miniOrb.textContent = '–';
      tag.className = 'nx-sig-tag sync';
      tag.textContent = state.randStatus === 'checking'
        ? (state.randCountdown > 0 ? `SCAN ${state.randCountdown}s` : 'READING')
        : 'CHECKING';
      word.className = 'nx-sig-word idle'; word.textContent = 'WAIT';
      sub.textContent = cfg.randFilter && !cfg.randAutoScan ? 'Tap RAND to verify' : 'Evaluating live feed...';
    }

    // Round + Level LED Rail
    const railEl = document.getElementById('nx-rail');
    const activePlan = state.round === 2 ? state.r2Plan : state.r1Plan;
    const rBadge = `<div class="nx-rbadge${state.round === 2 ? ' r2' : ''}">${isWaitWin ? 'R2·W' : 'R' + state.round}</div>`;
    const nodesHtml = Array.from({ length: cfg.levels }, (_, i) => {
      const cls = ['nx-node'];
      if (isWaitWin) cls.push('waiting');
      else {
        if (i < state.level) cls.push('done');
        if (i === state.level) {
          cls.push('active');
          if (state.round === 2) cls.push('r2-act');
        }
      }
      const amt = activePlan[i] || 0;
      return `<div class="${cls.join(' ')}" title="₹${amt}">${i + 1}</div>`;
    }).join('');
    railEl.innerHTML = rBadge + nodesHtml;

    // Stats
    document.getElementById('nx-pool').textContent = '₹' + fmt(state.sessionPool);
    document.getElementById('nx-bal').textContent = '₹' + fmt(state.balance);
    document.getElementById('nx-bet').textContent = (isWaitWin || isBWait || isSyncWait || isWaitFilter || !hasConfirm)
      ? 'WAIT'
      : '₹' + fmt(state.pendingBet ? state.pendingBet.stake : currentStake());

    const pnlEl = document.getElementById('nx-pnl');
    pnlEl.textContent = (state.pnl >= 0 ? '+₹' : '−₹') + fmt(Math.abs(state.pnl));
    pnlEl.style.color = state.pnl > 0 ? '#34d399' : state.pnl < 0 ? '#f87171' : '#f8fafc';

    document.getElementById('nx-step-lbl').textContent = isWaitWin ? 'R2 WAIT' : `R${state.round} LVL`;
    document.getElementById('nx-step').textContent = isWaitWin ? 'HOLD' : `${state.level + 1}/${cfg.levels}`;

    const startBtn = document.getElementById('nx-start');
    startBtn.textContent = state.running ? '■ STOP' : '▶ START';
    startBtn.className = 'nx-btn ' + (state.running ? 'stop' : 'start');

    // 200-Period History
    const total = state.wins + state.losses;
    const pct = total ? Math.round((state.wins / total) * 100) : 0;
    document.getElementById('nx-wl').textContent = `${state.wins}W / ${state.losses}L (${pct}%)`;
    document.getElementById('nx-hcnt').textContent = `${state.historyLog.length}/${MAX_HISTORY}`;

    const tbody = document.getElementById('nx-tbody');
    if (state.historyLog.length > 0) {
      tbody.innerHTML = state.historyLog.map(r => {
        const abt = `${r.topPick || '–'}/${r.botPick || '–'}/${r.trendPick || '–'}`;
        const cfm = r.confirmPick
          ? `<span class="${r.confirmPick === 'B' ? 'nx-b' : 'nx-s'}">${r.confirmPick}</span>`
          : (r.isBWait ? `<span class="nx-skip">B·W</span>` : `<span class="nx-skip">W</span>`);
        const stCls = (r.status === 'WIN' || r.status === 'B-OK')
          ? 'nx-w'
          : (r.status === 'LOSS' ? 'nx-l' : 'nx-skip');
        const rPrefix = r.isBet && r.round === 2 ? `<span class="nx-rtag">R2</span>` : '';
        const betStr = r.isBet ? `${rPrefix}₹${fmt(r.stake)}` : (r.isHold ? 'HOLD' : '—');
        return `
          <tr>
            <td>#${shortP(r.period)}</td>
            <td>${abt}</td>
            <td>${cfm}</td>
            <td>${r.resNum}(${r.resSize})</td>
            <td>${betStr}</td>
            <td class="${stCls}">${r.status}</td>
          </tr>
        `;
      }).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="6" style="color:#64748b;padding:12px;">Waiting for round...</td></tr>`;
    }
  }

  /* ========================== Main Loop ========================== */
  function updateLoop() {
    const allFound = scrapeAllRows();
    if (allFound.length === 0) return;
    if (!root) mountUI();

    if (cfg.realMode) {
      const liveBal = scrapeBalance();
      if (liveBal !== null) {
        const hadZero = state.balance <= 0;
        state.balance = liveBal;
        if (hadZero && state.round === 1 && state.level === 0 && !state.waitingVirtualWin) {
          resetCyclePool();
        }
      }
    }

    const newest = allFound[0];
    const targetPer = nextPeriod(newest.period);
    const secLeft = scrapeTimerSec();
    const elapsed = cfg.roundSec - secLeft;
    state.lastTargetPer = targetPer;

    // 1. Settle Active Bet (Round 1 or Round 2)
    let settled = false;
    if (state.pendingBet && gtePeriod(newest.period, state.pendingBet.period)) {
      const matched = allFound.find(x => x.period === state.pendingBet.period);
      if (matched) {
        const b = state.pendingBet;
        const won = b.pick === matched.size;

        updateChannelAfterResult(b.topPick, b.botPick, matched.size, false, b.trendPick);

        if (won) {
          const profit = +(b.stake * PAYOUT).toFixed(2);
          if (!b.real) state.balance = +(state.balance + b.stake + profit).toFixed(2);
          state.pnl = +(state.pnl + profit).toFixed(2);
          state.wins++;
          resetCyclePool();
          showToast(`WIN +₹${fmt(profit)} · R1 Reset`);
        } else {
          state.pnl = +(state.pnl - b.stake).toFixed(2);
          state.losses++;
          if (b.round === 1) {
            if (state.level + 1 >= cfg.levels) {
              state.round = 2;
              state.level = 0;
              state.waitingVirtualWin = true;
              showToast('R1 ended — Waiting 1 Win');
            } else {
              state.level += 1;
            }
          } else {
            if (state.level + 1 >= cfg.levels) {
              resetCyclePool();
              stopBot('R2 ended — Auto Stopped');
            } else {
              state.level += 1;
            }
          }
        }

        pushHistory({
          period: matched.period,
          topPick: b.topPick,
          botPick: b.botPick,
          trendPick: b.trendPick,
          confirmPick: b.pick,
          resNum: matched.num,
          resSize: matched.size,
          stake: b.stake,
          round: b.round,
          isBet: true,
          isHold: false,
          isBWait: false,
          status: won ? 'WIN' : 'LOSS',
        });
        settled = true;
      }
      state.pendingBet = null;
      state.lastEval = null;
    }

    // 2. Settle Passive Evaluation / CH-B 1R Wait / Re-Sync / R2 Virtual Win Wait
    if (!settled && state.lastEval && gtePeriod(newest.period, state.lastEval.period)) {
      const matched = allFound.find(x => x.period === state.lastEval.period);
      if (matched) {
        const ev = state.lastEval;
        updateChannelAfterResult(ev.topPick, ev.botPick, matched.size, !!ev.isBWait, ev.trendPick);

        let status = 'SKIP';
        if (ev.isBWait) {
          status = (ev.botPick && ev.botPick === matched.size) ? 'B-OK' : 'B-NO';
        } else if (ev.confirmPick) {
          const won = ev.confirmPick === matched.size;
          status = won ? 'WIN' : 'LOSS';
          if (won) state.wins++;
          else state.losses++;

          if (state.running && ev.isVirtualWait) {
            if (won) {
              state.waitingVirtualWin = false;
              state.round = 2;
              state.level = 0;
              showToast('1 Win hit — Round 2 ON');
            } else {
              showToast('Wait loss — Waiting 1 Win');
            }
          }
        }

        pushHistory({
          period: matched.period,
          topPick: ev.topPick,
          botPick: ev.botPick,
          trendPick: ev.trendPick,
          confirmPick: ev.confirmPick,
          resNum: matched.num,
          resSize: matched.size,
          stake: 0,
          round: state.round,
          isBet: false,
          isHold: !!(ev.isBWait || (ev.isVirtualWait && ev.confirmPick)),
          isBWait: !!ev.isBWait,
          status,
        });
      }
      state.lastEval = null;
    }

    // 3. New Period Setup
    const isNew = !state.lastAnalyzedPeriod || gtPeriod(newest.period, state.lastAnalyzedPeriod);
    if (isNew) {
      const isInitialLoad = !state.lastAnalyzedPeriod;
      state.lastAnalyzedPeriod = newest.period;

      // Instant bootstrap if 11+ rows are visible on first load (saves waiting 1 round)
      if (isInitialLoad && state.channelWait && !state.activeChannel) {
        bootstrapChannel(allFound);
      }

      const dual = computeDualAnchor(allFound);
      const trend = detectTrendSignal(allFound);

      state.dualReady = dual.ready;
      state.topPick = dual.topPick;
      state.botPick = dual.botPick;
      state.trendPick = trend.pick;
      state.trendStrong = trend.strong;

      state.randPeriod = null;
      state.randStatus = 'idle';
      state.randCountdown = 0;
      state.randNum = null;
      state.randPick = null;

      state.lastEval = {
        period: targetPer,
        topPick: state.topPick,
        botPick: state.botPick,
        trendPick: state.trendPick,
        randPick: null,
        confirmPick: null,
        confirmSource: null,
        isVirtualWait: state.running && state.waitingVirtualWin,
        isBWait: !!state.bWaitCheck,
      };

      updateConfirmDecision();

      if (state.running && state.pnl >= cfg.targetProfit) {
        stopBot(`Target ₹${fmt(cfg.targetProfit)} reached`);
      }
    }

    // 4. Optional Random 5s Bubble Scan (only when randFilter is ON)
    const anchorReady = getActiveAnchorPick();
    const trendReadyForScan = cfg.trendMode !== 'confirm' || (anchorReady && state.trendPick === anchorReady);
    if (
      cfg.randFilter &&
      cfg.randAutoScan &&
      anchorReady &&
      trendReadyForScan &&
      state.randPeriod !== targetPer &&
      !state.uiBusy &&
      !showSettings &&
      !showGames &&
      elapsed >= RAND_START_ELAPSED &&
      secLeft > RAND_MIN_SEC_LEFT
    ) {
      triggerRandomCheck(targetPer, false);
    }

    // 5. Auto-Bet on confirmed signal when not in wait/re-sync/R2 virtual-win wait
    const randResolved = !cfg.randFilter || state.randStatus === 'done';
    if (
      state.running &&
      !state.waitingVirtualWin &&
      !state.channelWait &&
      !state.bWaitCheck &&
      state.confirmPick &&
      !state.pendingBet &&
      !state.uiBusy &&
      randResolved &&
      elapsed >= BET_MIN_ELAPSED &&
      secLeft > CUTOFF_SEC + 1
    ) {
      placeBet(targetPer, state.confirmPick, false);
    }

    // 6. Clock & Progress
    const perEl = document.getElementById('nx-per');
    const tmEl = document.getElementById('nx-tm');
    const barEl = document.getElementById('nx-progbar');
    if (perEl) perEl.textContent = '#' + shortP(targetPer);
    if (tmEl) {
      const mm = String(Math.floor(secLeft / 60)).padStart(2, '0');
      const ss = String(secLeft % 60).padStart(2, '0');
      tmEl.textContent = `${mm}:${ss}`;
    }
    if (barEl) {
      const pctBar = Math.max(0, Math.min(100, ((cfg.roundSec - secLeft) / cfg.roundSec) * 100));
      barEl.style.width = pctBar + '%';
    }

    renderUI();
  }

  function boot() {
    mountUI();
    clearInterval(loopTimer);
    loopTimer = setInterval(updateLoop, 900);
  }

  window.ASOverlay = {
    togglePanel: () => {
      uiState.hidden = !uiState.hidden;
      lsSet(LS_UI, uiState);
      if (root) root.classList.toggle('as-hidden', uiState.hidden);
    },
    start: () => startBot(),
    stop: () => stopBot('Auto Bot Stopped'),
    betOnce: () => {
      if (state.waitingVirtualWin) {
        showToast('Waiting for 1 win');
      } else if (state.bWaitCheck) {
        showToast('Waiting 1R on CH-B');
      } else if (state.channelWait) {
        showToast('Syncing channel...');
      } else if (state.confirmPick && state.lastTargetPer && (!state.pendingBet || state.pendingBet.period !== state.lastTargetPer)) {
        placeBet(state.lastTargetPer, state.confirmPick, true);
      } else {
        showToast('No confirmed signal yet');
      }
    },
    setSource: () => {},
    _remount: () => mountUI(),
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
