/*
 * APEX 3D AI – Android WebView Floating Console
 * Public API: window.ASOverlay.{togglePanel, start, stop, betOnce, setSource, _remount}
 */
(function () {
  'use strict';

  // Re-injection guard (SPA routes / repeated onPageFinished)
  if (window.ASOverlay) {
    if (!document.getElementById('as-root')) window.ASOverlay._remount();
    return;
  }

  /* ============================ Config & Storage ============================ */
  const MAX_HISTORY = 200;
  const PAYOUT = 0.96;
  const MIN_ELAPSED_SEC = 10;
  const DELAY_MIN_MS = 2000;
  const DELAY_MAX_MS = 5000;
  const CUTOFF_SEC = 5;

  const LS_CFG = 'as_3d_cfg_v1';
  const LS_POS = 'as_3d_pos_v1';
  const LS_UI = 'as_3d_ui_v1';
  const LS_HIST = 'as_3d_hist_v1';

  const ROW_RE = /(20\d{10,})\s+(\d)\s+(Big|Small)/gi;
  const BAL_RE = /[₹]\s*([\d,]+\.?\d*)/;

  const DEFAULTS = {
    realMode: false,      // Default SIM for safe check; tap badge to switch REAL
    playPct: 50,          // % of current balance distributed across 4 paid bets (5-step cycle)
    mult: 2,              // 2 = 2X, 3 = 3X
    targetProfit: 500,    // Auto-stop profit target (Rs)
    roundSec: 30,         // 30s or 60s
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

  let cfg = lsGet(LS_CFG, Object.assign({}, DEFAULTS));
  let uiState = lsGet(LS_UI, { min: false, hidden: false, showHist: true });
  const savedHist = lsGet(LS_HIST, { rows: [], wins: 0, losses: 0 });

  const state = {
    running: false,
    step: 0,              // 0: B1, 1: B2, 2: WAIT, 3: B3, 4: B4
    sessionPool: 0,
    balance: cfg.simBalance,
    pnl: 0,
    wins: Number(savedHist.wins) || 0,
    losses: Number(savedHist.losses) || 0,
    historyLog: Array.isArray(savedHist.rows) ? savedHist.rows.slice(0, MAX_HISTORY) : [],
    pendingBet: null,     // { period, pick, stake, real, step }
    lastPred: null,       // { period, pick, ready, isWaitStep }
    lastAnalyzedPeriod: null,
    isPlacing: false,
    currentPick: null,    // 'B' | 'S' | null
    ready: false,
  };

  let root = null;
  let showSettings = false;
  let loopTimer = null;

  /* ============================ Helpers ============================ */
  const randMs = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fmt = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const keepAwake = on => { try { window.AndroidSuite && window.AndroidSuite.setKeepScreenOn(on); } catch (e) {} };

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
    if (state.historyLog.length > MAX_HISTORY) {
      state.historyLog.length = MAX_HISTORY;
    }
    saveHistory();
  }

  /* ===================== 5-Step / 4-Bet Plan ===================== */
  // Step 0 -> stakes[0] (B1)
  // Step 1 -> stakes[1] (B2)
  // Step 2 -> WAIT (0)
  // Step 3 -> stakes[2] (B3)
  // Step 4 -> stakes[3] (B4)
  function getFourBetPlan(pool, mult) {
    const safePool = Math.max(0, Number(pool) || 0);
    const m = Math.max(1, Number(mult) || 2);
    const weights = [1, m, m * m, m * m * m];
    const wSum = weights.reduce((a, b) => a + b, 0);
    return weights.map(w => Math.max(1, Math.floor((safePool * w) / wSum)));
  }

  function stepToBetIdx(step) {
    if (step === 0) return 0;
    if (step === 1) return 1;
    if (step === 3) return 2;
    if (step === 4) return 3;
    return -1; // step 2 is WAIT
  }

  function resetCyclePool() {
    const bal = Math.max(0, Number(state.balance) || 0);
    state.sessionPool = +((bal * cfg.playPct) / 100).toFixed(2);
    state.step = 0;
  }

  function currentStake() {
    const idx = stepToBetIdx(state.step);
    if (idx < 0) return 0;
    if (state.sessionPool <= 0 && state.balance > 0) {
      state.sessionPool = +((state.balance * cfg.playPct) / 100).toFixed(2);
    }
    const plan = getFourBetPlan(state.sessionPool, cfg.mult);
    return plan[idx] || 1;
  }

  /* ========================== DOM Scraper ========================== */
  function scrapeAllRows() {
    if (!document.body) return [];
    const text = document.body.innerText || '';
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
    if (!document.body) return null;
    const text = document.body.innerText || '';
    const m = text.match(BAL_RE);
    if (m) {
      const val = parseFloat(m[1].replace(/,/g, ''));
      if (!isNaN(val)) return val;
    }
    const els = document.querySelectorAll('[class*="balance"], [class*="Balance"], #bal');
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (el.closest('#as-root')) continue;
      const val = parseFloat((el.innerText || '').replace(/[^\d.]/g, ''));
      if (!isNaN(val) && val >= 0) return val;
    }
    return null;
  }

  function scrapeTimerSec() {
    const el = document.querySelector('.TimeLeft__C-time, [class*="TimeLeft"], #timer');
    if (el && !el.closest('#as-root')) {
      const d = (el.innerText || '').replace(/[^\d]/g, '');
      if (d.length >= 4) {
        const mm = parseInt(d.slice(-4, -2), 10) || 0;
        const ss = parseInt(d.slice(-2), 10) || 0;
        const total = mm * 60 + ss;
        if (total >= 0 && total <= 300) return total;
      }
    }
    return cfg.roundSec - (Math.floor(Date.now() / 1000) % cfg.roundSec);
  }

  /* ========================== Signal Core ========================== */
  // Runs silently under the hood; never exposed on the UI
  function computeSignal(newestFirstRows, targetPer) {
    if (!newestFirstRows || newestFirstRows.length < 5 || !targetPer) {
      return { ready: false, pick: null };
    }
    const digits = String(targetPer).replace(/\D/g, '');
    if (!digits) return { ready: false, pick: null };

    const pLast = Number(digits.slice(-1));
    const fifthNum = Number(newestFirstRows[4].num); // 5th latest result
    const basePick = singleDigit(pLast + fifthNum) >= 5 ? 'B' : 'S';
    const isOddPeriod = (pLast % 2) === 1;
    const pick = isOddPeriod ? basePick : (basePick === 'B' ? 'S' : 'B');

    return { ready: true, pick };
  }

  /* ======================= Vue/Vant AutoClicker ======================= */
  async function executeRealBet(pickSize, amount, targetPeriod, isManual) {
    const label = pickSize === 'B' ? 'BIG' : 'SMALL';
    state.isPlacing = true;
    try {
      if (!isManual) {
        const waitMs = randMs(DELAY_MIN_MS, DELAY_MAX_MS);
        showToast(`Waiting ${(waitMs / 1000).toFixed(1)}s...`);
        await sleep(waitMs);
        if (!state.running) return false;
      }

      if (!state.pendingBet || state.pendingBet.period !== targetPeriod) return false;
      if (scrapeTimerSec() <= CUTOFF_SEC) {
        showToast('Low time — skipped');
        return false;
      }

      const sel = pickSize === 'B' ? '.Betting__C-foot-b, .bbig' : '.Betting__C-foot-s, .bsm';
      let betBtn = document.querySelector(sel);
      if (!betBtn) {
        const all = document.querySelectorAll('div, button');
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.closest('#as-root')) continue;
          if (el.innerText && el.innerText.trim().toUpperCase() === label && el.offsetHeight > 10) {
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
      await sleep(randMs(320, 650));

      const inputs = document.querySelectorAll('input.van-stepper__input, input[type="tel"], input[type="number"], input');
      let activeInput = null;
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i];
        if (inp.closest('#as-root')) continue;
        if (inp.offsetParent !== null && inp.type !== 'hidden') {
          activeInput = inp;
          break;
        }
      }

      if (activeInput) {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        const cleanAmt = Math.max(1, Math.round(amount));
        if (desc && desc.set) desc.set.call(activeInput, cleanAmt);
        else activeInput.value = cleanAmt;
        activeInput.dispatchEvent(new Event('input', { bubbles: true }));
        activeInput.dispatchEvent(new Event('change', { bubbles: true }));
      }

      await sleep(randMs(320, 650));

      const btns = document.querySelectorAll('.but-amount, .van-button--normal, button, div[class*="confirm"]');
      let confirmBtn = null;
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (b.closest('#as-root')) continue;
        const txt = (b.innerText || '').toLowerCase();
        if (b.offsetParent !== null && (txt.includes('total amount') || txt.includes('confirm') || b.classList.contains('but-amount'))) {
          confirmBtn = b;
          break;
        }
      }

      if (confirmBtn) {
        confirmBtn.click();
        showToast(`Bet ₹${fmt(amount)} · ${label}`);
        return true;
      }

      showToast('Confirm button not found');
      return false;
    } catch (e) {
      return false;
    } finally {
      state.isPlacing = false;
    }
  }

  function placeBet(targetPeriod, pick, isManual) {
    if (state.isPlacing) return;
    if (state.step === 2) {
      if (isManual) showToast('Hold phase active');
      return;
    }
    if (state.step === 0 && state.sessionPool <= 0) resetCyclePool();

    const stake = currentStake();
    if (stake <= 0) return;
    if (state.balance > 0 && stake > state.balance) {
      stopBot('Balance low — stopped');
      return;
    }

    const betObj = { period: targetPeriod, pick, stake, real: cfg.realMode, step: state.step };
    state.pendingBet = betObj;
    state.lastPred = { period: targetPeriod, pick, ready: true, isWaitStep: false };

    if (cfg.realMode) {
      executeRealBet(pick, stake, targetPeriod, isManual).then(ok => {
        if (!ok && state.pendingBet === betObj) {
          // Revert active bet so passive tracking stays intact without advancing cycle step
          state.pendingBet = null;
          state.lastPred = { period: targetPeriod, pick, ready: true, isWaitStep: false };
          renderUI();
        }
      });
    } else {
      state.balance = +(state.balance - stake).toFixed(2);
      showToast(`SIM ₹${fmt(stake)} · ${pick === 'B' ? 'BIG' : 'SMALL'}`);
    }
    renderUI();
  }

  function startBot() {
    if (state.running) return;
    if (state.step === 0) resetCyclePool();
    state.running = true;
    if (state.lastPred && state.lastPred.ready && state.step === 2) {
      state.lastPred.isWaitStep = true;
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
        50% { opacity: 0.38; }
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
        top: 60px;
        right: 8px;
        width: 256px !important;
        max-height: 84vh;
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
        position: relative;
        width: 46px;
        height: 46px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 20px;
        font-weight: 900;
        color: #fff;
        cursor: pointer;
        touch-action: none;
        text-shadow: 0 2px 4px rgba(0,0,0,0.65);
        background: radial-gradient(circle at 32% 28%, #fde68a 0%, #f59e0b 32%, #92400e 76%, #291505 100%);
        box-shadow:
          0 8px 18px rgba(0,0,0,0.72),
          0 0 18px rgba(245,158,11,0.5),
          inset 0 2px 4px rgba(255,255,255,0.55),
          inset 0 -5px 8px rgba(0,0,0,0.45);
        border: 1.5px solid rgba(255,255,255,0.35);
      }
      .nx-mini-orb.small {
        background: radial-gradient(circle at 32% 28%, #e0f2fe 0%, #38bdf8 30%, #0369a1 76%, #062136 100%);
        box-shadow:
          0 8px 18px rgba(0,0,0,0.72),
          0 0 18px rgba(56,189,248,0.55),
          inset 0 2px 4px rgba(255,255,255,0.6),
          inset 0 -5px 8px rgba(0,0,0,0.45);
      }
      .nx-mini-orb.wait {
        background: radial-gradient(circle at 32% 28%, #fef3c7 0%, #d97706 38%, #451a03 82%, #1c0c02 100%);
        box-shadow:
          0 8px 18px rgba(0,0,0,0.72),
          0 0 16px rgba(251,191,36,0.5),
          inset 0 2px 4px rgba(255,255,255,0.45),
          inset 0 -5px 8px rgba(0,0,0,0.5);
      }
      .nx-mini-orb.idle {
        background: radial-gradient(circle at 32% 28%, #94a3b8 0%, #334155 48%, #0f172a 90%);
        box-shadow: 0 8px 18px rgba(0,0,0,0.72), inset 0 2px 4px rgba(255,255,255,0.35);
      }
      .nx-mini-orb::after {
        content: '';
        position: absolute;
        top: 6px;
        left: 9px;
        width: 14px;
        height: 8px;
        border-radius: 50%;
        background: rgba(255,255,255,0.55);
        filter: blur(1px);
        transform: rotate(-28deg);
        pointer-events: none;
      }

      /* Main 3D Extruded Hardware Chassis */
      .nx-chassis {
        position: relative;
        border-radius: 18px;
        background: linear-gradient(155deg, #202b42 0%, #101727 42%, #090e1a 100%);
        border-top: 1.5px solid rgba(255,255,255,0.28);
        border-left: 1px solid rgba(255,255,255,0.16);
        border-right: 1px solid rgba(0,0,0,0.65);
        border-bottom: 5px solid #04070e;
        box-shadow:
          0 16px 32px rgba(0,0,0,0.82),
          0 5px 0 #0a0f1d,
          0 0 26px rgba(245,158,11,0.14),
          inset 0 1px 0 rgba(255,255,255,0.2),
          inset 0 -3px 8px rgba(0,0,0,0.55);
        transform: rotateX(2deg);
        transform-style: preserve-3d;
        overflow: hidden;
        color: #f8fafc;
      }
      .nx-chassis::before {
        content: '';
        position: absolute;
        inset: 0;
        background: linear-gradient(135deg, rgba(255,255,255,0.08) 0%, transparent 38%, transparent 100%);
        pointer-events: none;
      }

      /* 3D Metallic Header */
      .nx-head {
        position: relative;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 10px 7px 10px;
        background: linear-gradient(180deg, #273452 0%, #151e33 55%, #0d1424 100%);
        border-bottom: 1.5px solid rgba(245,158,11,0.38);
        box-shadow: 0 3px 10px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.24);
        cursor: move;
        touch-action: none;
        overflow: hidden;
      }
      .nx-head::after {
        content: '';
        position: absolute;
        top: 0; left: 0; width: 42%; height: 100%;
        background: linear-gradient(90deg, transparent, rgba(255,255,255,0.14), transparent);
        animation: nxSheen 5.5s ease-in-out infinite;
        pointer-events: none;
      }
      .nx-gem {
        width: 22px;
        height: 22px;
        border-radius: 7px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        font-weight: 900;
        color: #1c1002;
        background: linear-gradient(145deg, #fef08a 0%, #f59e0b 55%, #b45309 100%);
        box-shadow:
          0 2px 6px rgba(0,0,0,0.55),
          inset 0 1px 1px rgba(255,255,255,0.7),
          inset 0 -2px 3px rgba(120,53,15,0.6);
        transform: rotate(-4deg);
      }
      .nx-brand { flex: 1; line-height: 1.1; }
      .nx-brand b {
        display: block;
        font-size: 11.5px;
        font-weight: 900;
        letter-spacing: 0.9px;
        background: linear-gradient(180deg, #fff7d6 0%, #fbbf24 100%);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
      }
      .nx-brand small {
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 7.5px;
        letter-spacing: 0.7px;
        color: #94a3b8;
        font-weight: 700;
      }
      .nx-led {
        display: inline-block;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: #64748b;
        box-shadow: 0 0 4px rgba(100,116,139,0.5);
      }
      .nx-led.on {
        background: #10b981;
        box-shadow: 0 0 8px #10b981;
        animation: nxLed 1.4s infinite;
      }
      .nx-led.hold {
        background: #f59e0b;
        box-shadow: 0 0 8px #f59e0b;
        animation: nxLed 1s infinite;
      }

      .nx-mode {
        padding: 3px 7px;
        border-radius: 99px;
        font-size: 8.5px;
        font-weight: 900;
        letter-spacing: 0.5px;
        cursor: pointer;
        border: 1px solid rgba(255,255,255,0.22);
        box-shadow: 0 2px 0 rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,255,255,0.35);
      }
      .nx-mode.real {
        background: linear-gradient(180deg, #f87171 0%, #dc2626 100%);
        color: #fff;
      }
      .nx-mode.sim {
        background: linear-gradient(180deg, #475569 0%, #1e293b 100%);
        color: #e2e8f0;
      }
      .nx-mode:active { transform: translateY(1px); box-shadow: 0 1px 0 rgba(0,0,0,0.6); }

      .nx-minbtn {
        width: 22px;
        height: 22px;
        border: 1px solid rgba(255,255,255,0.18);
        border-radius: 7px;
        background: linear-gradient(180deg, #334155 0%, #0f172a 100%);
        color: #e2e8f0;
        font-size: 13px;
        font-weight: 900;
        line-height: 1;
        cursor: pointer;
        box-shadow: 0 2px 0 #020617, inset 0 1px 0 rgba(255,255,255,0.25);
      }
      .nx-minbtn:active { transform: translateY(1px); box-shadow: 0 1px 0 #020617; }

      .nx-body { padding: 8px 9px 9px 9px; }

      /* Recessed Meta Row */
      .nx-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 4px 8px;
        border-radius: 8px;
        background: linear-gradient(180deg, #060a14 0%, #0d1424 100%);
        border: 1px solid rgba(255,255,255,0.08);
        box-shadow: inset 0 2px 5px rgba(0,0,0,0.75);
        font-size: 9.5px;
        color: #94a3b8;
        margin-bottom: 8px;
      }
      .nx-meta b { color: #f8fafc; font-weight: 800; letter-spacing: 0.4px; }
      .nx-clock {
        color: #38bdf8 !important;
        font-variant-numeric: tabular-nums;
      }

      /* 3D Recessed Signal Chamber */
      .nx-chamber {
        position: relative;
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 10px 11px;
        border-radius: 14px;
        background:
          radial-gradient(circle at 22% 50%, rgba(245,158,11,0.12) 0%, transparent 55%),
          linear-gradient(180deg, #050811 0%, #0c1322 50%, #070b16 100%);
        border-top: 1px solid rgba(0,0,0,0.85);
        border-left: 1px solid rgba(0,0,0,0.7);
        border-right: 1px solid rgba(255,255,255,0.1);
        border-bottom: 1px solid rgba(255,255,255,0.14);
        box-shadow:
          inset 0 6px 14px rgba(0,0,0,0.85),
          inset 0 -2px 6px rgba(56,189,248,0.08),
          0 1px 0 rgba(255,255,255,0.08);
        margin-bottom: 7px;
      }
      .nx-chamber.small {
        background:
          radial-gradient(circle at 22% 50%, rgba(56,189,248,0.14) 0%, transparent 55%),
          linear-gradient(180deg, #050811 0%, #0c1322 50%, #070b16 100%);
      }
      .nx-chamber.hold {
        background:
          radial-gradient(circle at 22% 50%, rgba(251,191,36,0.14) 0%, transparent 55%),
          linear-gradient(180deg, #050811 0%, #14120a 50%, #070b16 100%);
      }

      .nx-orb-stage {
        position: relative;
        width: 58px;
        height: 62px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .nx-orb {
        position: relative;
        width: 50px;
        height: 50px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 22px;
        font-weight: 900;
        color: #fff;
        text-shadow: 0 2px 5px rgba(0,0,0,0.65);
        animation: nxFloat 3s ease-in-out infinite;
        background: radial-gradient(circle at 32% 26%, #fef9c3 0%, #fbbf24 26%, #b45309 68%, #361803 100%);
        box-shadow:
          0 0 20px rgba(245,158,11,0.55),
          inset 0 3px 6px rgba(255,255,255,0.65),
          inset 0 -7px 10px rgba(0,0,0,0.5);
        border: 1px solid rgba(255,255,255,0.35);
      }
      .nx-orb.small {
        background: radial-gradient(circle at 32% 26%, #e0f2fe 0%, #38bdf8 26%, #0284c7 68%, #042138 100%);
        box-shadow:
          0 0 20px rgba(56,189,248,0.58),
          inset 0 3px 6px rgba(255,255,255,0.68),
          inset 0 -7px 10px rgba(0,0,0,0.5);
      }
      .nx-orb.wait {
        background: radial-gradient(circle at 32% 26%, #fef3c7 0%, #f59e0b 32%, #78350f 74%, #260f02 100%);
        box-shadow:
          0 0 18px rgba(245,158,11,0.45),
          inset 0 3px 5px rgba(255,255,255,0.5),
          inset 0 -7px 10px rgba(0,0,0,0.55);
      }
      .nx-orb.idle {
        background: radial-gradient(circle at 32% 26%, #94a3b8 0%, #334155 45%, #0f172a 88%);
        box-shadow:
          0 0 12px rgba(148,163,184,0.28),
          inset 0 3px 5px rgba(255,255,255,0.35),
          inset 0 -6px 9px rgba(0,0,0,0.55);
      }
      .nx-orb::after {
        content: '';
        position: absolute;
        top: 6px;
        left: 10px;
        width: 16px;
        height: 9px;
        border-radius: 50%;
        background: rgba(255,255,255,0.62);
        filter: blur(1px);
        transform: rotate(-28deg);
      }
      .nx-orb-shadow {
        width: 36px;
        height: 6px;
        margin-top: 4px;
        border-radius: 50%;
        background: radial-gradient(ellipse, rgba(245,158,11,0.55) 0%, transparent 72%);
        animation: nxPulseShadow 3s ease-in-out infinite;
      }
      .nx-orb-shadow.small {
        background: radial-gradient(ellipse, rgba(56,189,248,0.55) 0%, transparent 72%);
      }
      .nx-orb-shadow.idle {
        background: radial-gradient(ellipse, rgba(148,163,184,0.35) 0%, transparent 72%);
      }

      .nx-sig-info { flex: 1; min-width: 0; }
      .nx-sig-tag {
        display: inline-block;
        padding: 2px 7px;
        border-radius: 99px;
        font-size: 7.5px;
        font-weight: 800;
        letter-spacing: 0.7px;
        margin-bottom: 3px;
        background: rgba(16,185,129,0.16);
        color: #34d399;
        border: 1px solid rgba(16,185,129,0.45);
      }
      .nx-sig-tag.hold {
        background: rgba(245,158,11,0.2);
        color: #fbbf24;
        border-color: rgba(245,158,11,0.55);
      }
      .nx-sig-tag.sync {
        background: rgba(148,163,184,0.16);
        color: #cbd5e1;
        border-color: rgba(148,163,184,0.35);
      }
      .nx-sig-word {
        font-size: 24px;
        font-weight: 900;
        line-height: 1.05;
        letter-spacing: 1px;
        color: #fbbf24;
        text-shadow: 0 2px 0 rgba(120,53,15,0.85), 0 0 14px rgba(245,158,11,0.45);
      }
      .nx-sig-word.small {
        color: #38bdf8;
        text-shadow: 0 2px 0 rgba(7,89,133,0.85), 0 0 14px rgba(56,189,248,0.45);
      }
      .nx-sig-word.idle {
        color: #94a3b8;
        font-size: 18px;
        text-shadow: none;
      }
      .nx-sig-sub {
        font-size: 8.5px;
        color: #94a3b8;
        margin-top: 2px;
        font-weight: 600;
      }

      /* Timer 3D Recessed Progress Bar */
      .nx-bar {
        height: 4px;
        border-radius: 99px;
        background: #060a14;
        box-shadow: inset 0 1px 3px rgba(0,0,0,0.9);
        overflow: hidden;
        margin-bottom: 7px;
      }
      .nx-bar i {
        display: block;
        height: 100%;
        width: 0%;
        border-radius: 99px;
        background: linear-gradient(90deg, #0ea5e9, #fbbf24);
        box-shadow: 0 0 8px rgba(251,191,36,0.65);
        transition: width 0.5s linear;
      }

      /* 5-Step 3D LED Rail (1 · 2 · W · 4 · 5) */
      .nx-rail {
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: 4px;
        margin-bottom: 7px;
      }
      .nx-node {
        height: 19px;
        border-radius: 6px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 8.5px;
        font-weight: 900;
        letter-spacing: 0.4px;
        color: #64748b;
        background: linear-gradient(180deg, #162036 0%, #0b111e 100%);
        border: 1px solid rgba(255,255,255,0.08);
        box-shadow: 0 2px 0 #020617, inset 0 1px 0 rgba(255,255,255,0.1);
      }
      .nx-node.wait-slot { color: #92400e; border-color: rgba(245,158,11,0.22); }
      .nx-node.done {
        color: #f87171;
        background: linear-gradient(180deg, #3b1219 0%, #1c090d 100%);
        border-color: rgba(239,68,68,0.45);
      }
      .nx-node.active {
        color: #052e16;
        background: linear-gradient(180deg, #6ee7b7 0%, #10b981 100%);
        border-color: #a7f3d0;
        box-shadow: 0 2px 0 #064e3b, 0 0 10px rgba(16,185,129,0.6), inset 0 1px 0 rgba(255,255,255,0.65);
      }
      .nx-node.active.wait-slot {
        color: #291505;
        background: linear-gradient(180deg, #fde68a 0%, #f59e0b 100%);
        border-color: #fef3c7;
        box-shadow: 0 2px 0 #78350f, 0 0 10px rgba(245,158,11,0.65), inset 0 1px 0 rgba(255,255,255,0.65);
      }

      /* 3D Raised Stat Cubes */
      .nx-stats {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 4px;
        margin-bottom: 8px;
      }
      .nx-cube {
        padding: 5px 2px;
        border-radius: 9px;
        text-align: center;
        background: linear-gradient(180deg, #1b263d 0%, #0e1525 100%);
        border-top: 1px solid rgba(255,255,255,0.18);
        border-bottom: 2.5px solid #04070e;
        box-shadow: 0 3px 6px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.12);
      }
      .nx-cube small {
        display: block;
        font-size: 7px;
        letter-spacing: 0.5px;
        color: #94a3b8;
        font-weight: 700;
        margin-bottom: 1px;
      }
      .nx-cube b {
        font-size: 9.5px;
        font-weight: 800;
        color: #f8fafc;
        white-space: nowrap;
      }

      /* 3D Extruded Hardware Push Buttons */
      .nx-btns {
        display: flex;
        gap: 5px;
        margin-bottom: 7px;
      }
      .nx-btn {
        flex: 1.25;
        height: 29px;
        border-radius: 9px;
        border: 1px solid rgba(255,255,255,0.22);
        font-size: 9.5px;
        font-weight: 900;
        letter-spacing: 0.5px;
        color: #fff;
        cursor: pointer;
        box-shadow: 0 3.5px 0 rgba(0,0,0,0.75), 0 5px 10px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.4);
        transition: transform 0.08s, box-shadow 0.08s;
      }
      .nx-btn:active {
        transform: translateY(2px);
        box-shadow: 0 1.5px 0 rgba(0,0,0,0.75), 0 2px 4px rgba(0,0,0,0.4);
      }
      .nx-btn.start {
        background: linear-gradient(180deg, #34d399 0%, #059669 100%);
        color: #022c22;
        box-shadow: 0 3.5px 0 #064e3b, 0 5px 12px rgba(16,185,129,0.35), inset 0 1px 0 rgba(255,255,255,0.55);
      }
      .nx-btn.stop {
        background: linear-gradient(180deg, #f87171 0%, #dc2626 100%);
        box-shadow: 0 3.5px 0 #7f1d1d, 0 5px 12px rgba(239,68,68,0.35), inset 0 1px 0 rgba(255,255,255,0.45);
      }
      .nx-btn.once {
        flex: 0.78;
        background: linear-gradient(180deg, #0ea5e9 0%, #0369a1 100%);
        box-shadow: 0 3.5px 0 #0c4a6e, inset 0 1px 0 rgba(255,255,255,0.45);
      }
      .nx-btn.icon {
        flex: 0.42;
        background: linear-gradient(180deg, #334155 0%, #1e293b 100%);
        box-shadow: 0 3.5px 0 #020617, inset 0 1px 0 rgba(255,255,255,0.28);
        font-size: 11px;
      }

      /* 3D Settings Drawer */
      .nx-cfg {
        display: none;
        padding: 7px;
        border-radius: 10px;
        background: linear-gradient(180deg, #0b1120 0%, #070b14 100%);
        border: 1px solid rgba(245,158,11,0.38);
        box-shadow: inset 0 3px 8px rgba(0,0,0,0.8);
        margin-bottom: 7px;
      }
      .nx-cfg.open { display: block; }
      .nx-cfg-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 5px;
        margin-bottom: 6px;
      }
      .nx-cfg label {
        display: block;
        font-size: 7.5px;
        font-weight: 800;
        color: #94a3b8;
        letter-spacing: 0.4px;
        margin-bottom: 2px;
      }
      .nx-cfg input, .nx-cfg select {
        width: 100%;
        padding: 4px 6px;
        border-radius: 6px;
        border: 1px solid #334155;
        background: #060a14;
        color: #f8fafc;
        font-size: 10px;
        font-weight: 700;
        box-shadow: inset 0 2px 4px rgba(0,0,0,0.8);
      }
      .nx-plan {
        font-size: 8px;
        line-height: 1.4;
        color: #a7f3d0;
        background: rgba(16,185,129,0.1);
        border: 1px solid rgba(16,185,129,0.28);
        border-radius: 6px;
        padding: 5px 6px;
        margin-bottom: 6px;
      }

      /* 200-Period History Deck */
      .nx-hist-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 4px 2px;
        border-top: 1px solid rgba(255,255,255,0.1);
        font-size: 8.5px;
        color: #94a3b8;
        font-weight: 700;
      }
      .nx-hist-toggle {
        color: #fbbf24;
        cursor: pointer;
        font-weight: 800;
      }
      .nx-tbl-wrap {
        max-height: 112px;
        overflow-y: auto;
        border-radius: 9px;
        background: #050811;
        border: 1px solid rgba(255,255,255,0.09);
        box-shadow: inset 0 3px 8px rgba(0,0,0,0.85);
        margin-top: 3px;
      }
      .nx-tbl {
        width: 100%;
        border-collapse: collapse;
        font-size: 8.8px;
        text-align: center;
      }
      .nx-tbl th {
        position: sticky;
        top: 0;
        background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
        color: #fbbf24;
        padding: 4px 2px;
        font-weight: 800;
        letter-spacing: 0.4px;
        border-bottom: 1px solid #334155;
        z-index: 1;
      }
      .nx-tbl td {
        padding: 3.5px 2px;
        border-bottom: 1px solid rgba(255,255,255,0.045);
        color: #cbd5e1;
      }
      .nx-w { color: #34d399 !important; font-weight: 900; }
      .nx-l { color: #f87171 !important; font-weight: 900; }
      .nx-b { color: #fbbf24 !important; font-weight: 900; }
      .nx-s { color: #38bdf8 !important; font-weight: 900; }

      /* 3D Toast Pill */
      #nx-toast {
        position: fixed;
        bottom: 72px;
        left: 50%;
        transform: translateX(-50%) translateY(8px);
        padding: 6px 14px;
        border-radius: 99px;
        background: linear-gradient(180deg, #1e293b 0%, #0b1120 100%);
        border: 1px solid rgba(245,158,11,0.7);
        box-shadow: 0 8px 20px rgba(0,0,0,0.75), inset 0 1px 0 rgba(255,255,255,0.22);
        color: #f8fafc;
        font-size: 10px;
        font-weight: 800;
        z-index: 1000000;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.22s, transform 0.22s;
      }
      #nx-toast.on {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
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

          <div class="nx-chamber" id="nx-chamber">
            <div class="nx-orb-stage">
              <div class="nx-orb idle" id="nx-orb">–</div>
              <div class="nx-orb-shadow idle" id="nx-orb-sh"></div>
            </div>
            <div class="nx-sig-info">
              <span class="nx-sig-tag sync" id="nx-tag">SYNCING</span>
              <div class="nx-sig-word idle" id="nx-word">WAIT</div>
              <div class="nx-sig-sub" id="nx-sigsub">Preparing signal...</div>
            </div>
          </div>

          <div class="nx-bar"><i id="nx-progbar"></i></div>

          <div class="nx-rail" id="nx-rail">
            <div class="nx-node" data-step="0">1</div>
            <div class="nx-node" data-step="1">2</div>
            <div class="nx-node wait-slot" data-step="2">W</div>
            <div class="nx-node" data-step="3">4</div>
            <div class="nx-node" data-step="4">5</div>
          </div>

          <div class="nx-stats">
            <div class="nx-cube"><small>BAL</small><b id="nx-bal">₹0</b></div>
            <div class="nx-cube"><small>BET</small><b id="nx-bet">₹0</b></div>
            <div class="nx-cube"><small>P/L</small><b id="nx-pnl">+₹0</b></div>
            <div class="nx-cube"><small>STEP</small><b id="nx-step">1/5</b></div>
          </div>

          <div class="nx-btns">
            <button class="nx-btn start" id="nx-start">▶ START</button>
            <button class="nx-btn once" id="nx-once">ONCE</button>
            <button class="nx-btn icon" id="nx-cfgbtn">⚙</button>
            <button class="nx-btn icon" id="nx-histbtn">📋</button>
          </div>

          <div class="nx-cfg" id="nx-cfg">
            <div class="nx-cfg-grid">
              <div><label>PLAY AMT (%)</label><input type="number" id="nx-in-pct" min="5" max="100" value="${cfg.playPct}"></div>
              <div>
                <label>MULTIPLIER</label>
                <select id="nx-in-mult">
                  <option value="2" ${cfg.mult === 2 ? 'selected' : ''}>2X</option>
                  <option value="3" ${cfg.mult === 3 ? 'selected' : ''}>3X</option>
                </select>
              </div>
              <div><label>TARGET ₹</label><input type="number" id="nx-in-target" min="10" value="${cfg.targetProfit}"></div>
              <div>
                <label>ROUND</label>
                <select id="nx-in-round">
                  <option value="30" ${cfg.roundSec === 30 ? 'selected' : ''}>30s</option>
                  <option value="60" ${cfg.roundSec === 60 ? 'selected' : ''}>60s</option>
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
                <tr><th>PER</th><th>SIG</th><th>RES</th><th>BET</th><th>ST</th></tr>
              </thead>
              <tbody id="nx-tbody">
                <tr><td colspan="5" style="color:#64748b;padding:12px;">Waiting for round...</td></tr>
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
    updatePlanPreview();
    renderUI();
  }

  function updatePlanPreview() {
    const el = document.getElementById('nx-plan');
    if (!el) return;
    const pct = Math.min(100, Math.max(1, Number(document.getElementById('nx-in-pct')?.value) || cfg.playPct));
    const mult = Number(document.getElementById('nx-in-mult')?.value) || cfg.mult;
    const pool = Math.round((state.balance * pct) / 100);
    const p = getFourBetPlan(pool, mult);
    el.innerHTML = `Pool (${pct}%): <b>₹${fmt(pool)}</b><br>S1:₹${p[0]} · S2:₹${p[1]} · <b>W</b> · S4:₹${p[2]} · S5:₹${p[3]}`;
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

    document.getElementById('nx-start').addEventListener('click', () => {
      state.running ? stopBot('Auto Bot Stopped') : startBot();
    });

    document.getElementById('nx-once').addEventListener('click', () => {
      if (!state.lastPred || !state.lastPred.ready) return showToast('Syncing data...');
      if (state.pendingBet && state.pendingBet.period === state.lastPred.period) {
        return showToast('Already placed');
      }
      placeBet(state.lastPred.period, state.lastPred.pick, true);
    });

    document.getElementById('nx-cfgbtn').addEventListener('click', () => {
      showSettings = !showSettings;
      document.getElementById('nx-cfg').classList.toggle('open', showSettings);
      if (showSettings) updatePlanPreview();
    });

    ['nx-in-pct', 'nx-in-mult'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('input', updatePlanPreview);
    });

    document.getElementById('nx-save').addEventListener('click', () => {
      cfg.playPct = Math.min(100, Math.max(5, Number(document.getElementById('nx-in-pct').value) || 50));
      cfg.mult = Number(document.getElementById('nx-in-mult').value) === 3 ? 3 : 2;
      cfg.targetProfit = Math.max(10, Number(document.getElementById('nx-in-target').value) || 500);
      cfg.roundSec = Number(document.getElementById('nx-in-round').value) === 60 ? 60 : 30;
      lsSet(LS_CFG, cfg);
      resetCyclePool();
      showSettings = false;
      document.getElementById('nx-cfg').classList.remove('open');
      showToast('Settings saved');
      renderUI();
    });

    document.getElementById('nx-reset').addEventListener('click', () => {
      stopBot();
      state.pnl = 0;
      state.wins = 0;
      state.losses = 0;
      state.pendingBet = null;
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
      active = true;
      moved = false;
      fromOrb = isOrb;
      sx = e.clientX;
      sy = e.clientY;
      const r = root.getBoundingClientRect();
      ox = r.left;
      oy = r.top;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
    };

    head.addEventListener('pointerdown', e => down(e, false));
    orb.addEventListener('pointerdown', e => down(e, true));

    window.addEventListener('pointermove', e => {
      if (!active) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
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

    const isHold = state.step === 2;
    const ledEl = document.getElementById('nx-led');
    const subStat = document.getElementById('nx-substat');
    if (state.running && isHold) {
      ledEl.className = 'nx-led hold';
      subStat.textContent = 'HOLD PHASE';
    } else if (state.running) {
      ledEl.className = 'nx-led on';
      subStat.textContent = 'ACTIVE';
    } else {
      ledEl.className = 'nx-led';
      subStat.textContent = 'STANDBY';
    }

    // Signal Chamber & 3D Orb
    const chamber = document.getElementById('nx-chamber');
    const orb = document.getElementById('nx-orb');
    const orbSh = document.getElementById('nx-orb-sh');
    const miniOrb = document.getElementById('nx-mini-orb');
    const tag = document.getElementById('nx-tag');
    const word = document.getElementById('nx-word');
    const sub = document.getElementById('nx-sigsub');

    if (!state.ready || !state.currentPick) {
      chamber.className = 'nx-chamber';
      orb.className = 'nx-orb idle';
      orb.textContent = '–';
      orbSh.className = 'nx-orb-shadow idle';
      miniOrb.className = 'nx-mini-orb idle';
      miniOrb.textContent = '–';
      tag.className = 'nx-sig-tag sync';
      tag.textContent = 'SYNCING';
      word.className = 'nx-sig-word idle';
      word.textContent = 'WAIT';
      sub.textContent = 'Preparing live feed...';
    } else {
      const isBig = state.currentPick === 'B';
      if (isHold && state.running) {
        chamber.className = 'nx-chamber hold';
        orb.className = 'nx-orb wait';
        orb.textContent = 'W';
        orbSh.className = 'nx-orb-shadow';
        miniOrb.className = 'nx-mini-orb wait';
        miniOrb.textContent = 'W';
        tag.className = 'nx-sig-tag hold';
        tag.textContent = 'STEP 3 · HOLD';
        word.className = 'nx-sig-word ' + (isBig ? '' : 'small');
        word.textContent = isBig ? 'BIG' : 'SMALL';
        sub.textContent = 'Observing round (no bet)';
      } else {
        chamber.className = 'nx-chamber ' + (isBig ? '' : 'small');
        orb.className = 'nx-orb ' + (isBig ? '' : 'small');
        orb.textContent = isBig ? 'B' : 'S';
        orbSh.className = 'nx-orb-shadow ' + (isBig ? '' : 'small');
        miniOrb.className = 'nx-mini-orb ' + (isBig ? '' : 'small');
        miniOrb.textContent = isBig ? 'B' : 'S';
        tag.className = 'nx-sig-tag';
        tag.textContent = isHold ? 'HOLD NEXT' : 'SIGNAL READY';
        word.className = 'nx-sig-word ' + (isBig ? '' : 'small');
        word.textContent = isBig ? 'BIG' : 'SMALL';
        sub.textContent = state.pendingBet
          ? `Placed ₹${fmt(state.pendingBet.stake)}`
          : `Next step: ${isHold ? 'HOLD' : '₹' + fmt(currentStake())}`;
      }
    }

    // 5-Step LED Rail
    const nodes = root.querySelectorAll('#nx-rail .nx-node');
    nodes.forEach(n => {
      const s = Number(n.dataset.step);
      n.classList.toggle('done', s < state.step);
      n.classList.toggle('active', s === state.step);
    });

    // Stats
    document.getElementById('nx-pool').textContent = '₹' + fmt(state.sessionPool);
    document.getElementById('nx-bal').textContent = '₹' + fmt(state.balance);
    document.getElementById('nx-bet').textContent = isHold
      ? 'WAIT'
      : '₹' + fmt(state.pendingBet ? state.pendingBet.stake : currentStake());

    const pnlEl = document.getElementById('nx-pnl');
    pnlEl.textContent = (state.pnl >= 0 ? '+₹' : '−₹') + fmt(Math.abs(state.pnl));
    pnlEl.style.color = state.pnl > 0 ? '#34d399' : state.pnl < 0 ? '#f87171' : '#f8fafc';

    document.getElementById('nx-step').textContent = isHold ? 'WAIT' : `${state.step + 1}/5`;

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
      tbody.innerHTML = state.historyLog.map(r => `
        <tr>
          <td>#${shortP(r.period)}</td>
          <td class="${r.pick === 'B' ? 'nx-b' : 'nx-s'}">${r.pick}</td>
          <td>${r.resNum}(${r.resSize})</td>
          <td>${r.isBet ? '₹' + fmt(r.stake) : (r.isWait ? 'HOLD' : '—')}</td>
          <td class="${r.won ? 'nx-w' : 'nx-l'}">${r.won ? 'WIN' : 'LOSS'}</td>
        </tr>
      `).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="5" style="color:#64748b;padding:12px;">Waiting for round...</td></tr>`;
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
        if (hadZero && state.step === 0) resetCyclePool();
      }
    }

    const newest = allFound[0];
    const targetPer = nextPeriod(newest.period);
    const secLeft = scrapeTimerSec();

    // 1. Settle Active Bet (Steps 1, 2, 4, 5)
    let settled = false;
    if (state.pendingBet && gtePeriod(newest.period, state.pendingBet.period)) {
      const matched = allFound.find(x => x.period === state.pendingBet.period);
      if (matched) {
        const b = state.pendingBet;
        const won = b.pick === matched.size;
        if (won) {
          const profit = +(b.stake * PAYOUT).toFixed(2);
          if (!b.real) state.balance = +(state.balance + b.stake + profit).toFixed(2);
          state.pnl = +(state.pnl + profit).toFixed(2);
          state.wins++;
          resetCyclePool();
          showToast(`WIN +₹${fmt(profit)} · Reset`);
        } else {
          state.pnl = +(state.pnl - b.stake).toFixed(2);
          state.losses++;
          if (state.step === 0) {
            state.step = 1;
          } else if (state.step === 1) {
            state.step = 2; // Step 3 WAIT
            showToast('Step 3: Hold');
          } else if (state.step === 3) {
            state.step = 4; // Step 5 Bet #4
          } else if (state.step === 4) {
            resetCyclePool();
            stopBot('Cycle ended — Stopped');
          }
        }
        pushHistory({
          period: matched.period,
          pick: b.pick,
          resNum: matched.num,
          resSize: matched.size,
          stake: b.stake,
          won,
          isBet: true,
          isWait: false,
        });
        settled = true;
      }
      state.pendingBet = null;
      state.lastPred = null;
    }

    // 2. Settle Passive Prediction / Step 3 Hold Round
    if (!settled && state.lastPred && state.lastPred.ready && gtePeriod(newest.period, state.lastPred.period)) {
      const matched = allFound.find(x => x.period === state.lastPred.period);
      if (matched) {
        const p = state.lastPred;
        const won = p.pick === matched.size;
        if (won) state.wins++;
        else state.losses++;

        if (state.running && p.isWaitStep) {
          if (won) {
            resetCyclePool();
            showToast('Hold passed · Reset');
          } else {
            state.step = 3; // Move to Step 4 (Bet #3)
            showToast('Hold missed · Step 4');
          }
        }

        pushHistory({
          period: matched.period,
          pick: p.pick,
          resNum: matched.num,
          resSize: matched.size,
          stake: 0,
          won,
          isBet: false,
          isWait: !!p.isWaitStep,
        });
      }
      state.lastPred = null;
    }

    // 3. Compute Next Signal on New Period
    const isNew = !state.lastAnalyzedPeriod || gtPeriod(newest.period, state.lastAnalyzedPeriod);
    if (isNew) {
      state.lastAnalyzedPeriod = newest.period;
      const sig = computeSignal(allFound, targetPer);
      state.ready = sig.ready;
      state.currentPick = sig.pick;
      state.lastPred = {
        period: targetPer,
        pick: sig.pick,
        ready: sig.ready,
        isWaitStep: state.running && state.step === 2,
      };

      if (state.running && state.pnl >= cfg.targetProfit) {
        stopBot(`Target ₹${fmt(cfg.targetProfit)} reached`);
      }
    }

    // 4. Auto-Bet Trigger (10s elapsed, >5s remaining, not in WAIT step)
    const elapsed = cfg.roundSec - secLeft;
    if (
      state.running &&
      state.step !== 2 &&
      state.lastPred &&
      state.lastPred.ready &&
      !state.pendingBet &&
      !state.isPlacing &&
      elapsed >= MIN_ELAPSED_SEC &&
      secLeft > CUTOFF_SEC + 1
    ) {
      placeBet(targetPer, state.lastPred.pick, false);
    }

    // 5. Clock & Progress Bar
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
      if (state.lastPred && state.lastPred.ready && (!state.pendingBet || state.pendingBet.period !== state.lastPred.period)) {
        placeBet(state.lastPred.period, state.lastPred.pick, true);
      }
    },
    setSource: () => {},
    _remount: () => mountUI(),
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
