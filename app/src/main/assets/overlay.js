/*
 * VIP Auto Bot – Android WebView Overlay
 * Features:
 *   - Default: 10-Period Trend AI (Straight / Opposite / SSBB->B / BBSS->S)
 *   - Toggle Button "SUM": (Target Period Last Digit + 5th Last Result Digit) -> Single Digit -> B (5-9) / S (0-4)
 *   - Playing Amount % Distributed Across N Levels (Resets on Current Balance after every WIN)
 *   - 3-Loss Pattern Wait (Waits for 3+ B, 3+ S, SSBB->B, or BBSS->S before Level 4)
 *   - Compact 248px UI + Live History Table
 */
(function () {
  'use strict';

  if (window.ASOverlay) {
    if (!document.getElementById('as-root')) window.ASOverlay._remount();
    return;
  }

  const LS_CFG = 'as_10p_cfg_v3';
  const LS_POS = 'as_10p_pos_v1';
  const ROW_RE = /(20\d{10,})\s+(\d)\s+(Big|Small)/gi;
  const BAL_RE = /[₹]\s*([\d,]+\.?\d*)/;

  const DEFAULTS = {
    realMode: true,       // true = Real DOM Clicks, false = Virtual Sim Test
    predMode: 'trend',    // 'trend' (default old logic) | 'sum' (Period Last + 5th Result)
    playPct: 50,          // % of current balance to distribute across levels
    lossLevels: 5,        // Total levels for the playing amount distribution
    mult: 2,              // 2 = 2X Martingale, 3 = 3X Level
    targetProfit: 500,    // Auto-stop profit target (Rs)
    roundSec: 30,
    simBalance: 1000,
  };

  function loadCfg() {
    try {
      const v = JSON.parse(localStorage.getItem(LS_CFG));
      return v ? Object.assign({}, DEFAULTS, v) : Object.assign({}, DEFAULTS);
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function saveCfg(c) {
    try { localStorage.setItem(LS_CFG, JSON.stringify(c)); } catch (e) {}
  }

  function loadPos() {
    try { return JSON.parse(localStorage.getItem(LS_POS)); } catch (e) { return null; }
  }

  function savePos(pos) {
    try { localStorage.setItem(LS_POS, JSON.stringify(pos)); } catch (e) {}
  }

  let cfg = loadCfg();
  if (cfg.predMode !== 'sum' && cfg.predMode !== 'trend') cfg.predMode = 'trend';

  let root = null;
  let minimized = false;
  let hidden = false;
  let showSettings = false;
  let showHistory = true;
  let loopTimer = null;

  const state = {
    running: false,
    lossLevel: 0,         // 0 to cfg.lossLevels - 1
    sessionPool: 0,       // Current cycle's allocated playing amount (e.g., 50% of balance)
    waitingPattern: false,// True after 3 consecutive losses until BBB/SSS/SSBB/BBSS appears
    triggeredPick: null,  // 'B' or 'S' locked when pattern triggers after 3-loss wait
    balance: cfg.simBalance,
    pnl: 0,
    wins: 0,
    losses: 0,
    pendingBet: null,     // { period, pick, stake, real }
    lastPred: null,       // { period, pick, blocked }
    lastAnalyzedPeriod: null,
    lastH10: [],          // Cached latest 10 periods (oldest -> newest)
    lastTargetPer: null,  // Cached target period string
    historyLog: [],       // [{ period, pick, resNum, resSize, stake, won, isBet }]
  };

  const randMs = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fmt = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const keepAwake = on => { try { window.AndroidSuite && window.AndroidSuite.setKeepScreenOn(on); } catch (e) {} };

  function nextPeriod(p) {
    try { return (BigInt(p) + 1n).toString(); }
    catch (e) { return String(Number(p) + 1); }
  }

  function shortP(p) {
    return p && String(p).length > 4 ? String(p).slice(-4) : String(p || '----');
  }

  function gtePeriod(a, b) {
    try { return BigInt(a) >= BigInt(b); }
    catch (e) { return String(a) >= String(b); }
  }

  function singleDigit(num) {
    let s = Math.abs(Math.floor(Number(num) || 0));
    while (s >= 10) {
      s = String(s).split('').reduce((a, d) => a + Number(d), 0);
    }
    return s;
  }

  /* ===================== LEVEL DISTRIBUTION ENGINE ===================== */
  function getLevelPlan(pool, levels, mult) {
    const safePool = Math.max(0, Number(pool) || 0);
    const L = Math.max(1, Math.floor(Number(levels) || 5));
    const M = Math.max(1, Number(mult) || 2);

    let weightSum = 0;
    for (let i = 0; i < L; i++) {
      weightSum += Math.pow(M, i);
    }

    const stakes = [];
    for (let i = 0; i < L; i++) {
      const raw = (safePool * Math.pow(M, i)) / weightSum;
      stakes.push(Math.max(1, Math.floor(raw)));
    }
    return stakes;
  }

  function resetCyclePool() {
    const bal = Math.max(0, Number(state.balance) || 0);
    state.sessionPool = +((bal * cfg.playPct) / 100).toFixed(2);
    state.lossLevel = 0;
    state.waitingPattern = false;
    state.triggeredPick = null;
  }

  function currentStake() {
    if (state.sessionPool <= 0 && state.balance > 0) {
      state.sessionPool = +((state.balance * cfg.playPct) / 100).toFixed(2);
    }
    const plan = getLevelPlan(state.sessionPool, cfg.lossLevels, cfg.mult);
    const idx = Math.min(state.lossLevel, plan.length - 1);
    return plan[idx] || 1;
  }

  /* ===================== 1. DOM SCRAPER ===================== */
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
      const val = parseFloat((els[i].innerText || '').replace(/[^\d.]/g, ''));
      if (!isNaN(val) && val >= 0) return val;
    }
    return null;
  }

  function scrapeTimerSec() {
    const el = document.querySelector('.TimeLeft__C-time, [class*="TimeLeft"], #timer');
    if (el) {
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

  /* ================= 2. TREND & SUM PREDICTION ENGINES ================= */
  function checkWaitTriggerPattern(history10) {
    const n = history10.length;
    if (n < 3) return null;
    const seq = history10.map(x => x.size);
    const tail3 = seq.slice(-3).join('');
    const tail4 = n >= 4 ? seq.slice(-4).join('') : '';

    if (tail3 === 'BBB') return { pick: 'B', label: '3+ Continue BIG (BBB)' };
    if (tail3 === 'SSS') return { pick: 'S', label: '3+ Continue SMALL (SSS)' };
    if (tail4 === 'SSBB') return { pick: 'B', label: 'SSBB Pattern -> BIG' };
    if (tail4 === 'BBSS') return { pick: 'S', label: 'BBSS Pattern -> SMALL' };

    return null;
  }

  // NEW: (Target Period Last Digit + 5th Last Result Digit) -> Single Digit -> B (5-9) / S (0-4)
  function analyzeSumLogic(history10, targetPer) {
    const n = history10.length;
    const seq = history10.map(x => x.size);
    const bCount = seq.filter(x => x === 'B').length;
    const sCount = n - bCount;

    if (n < 5) {
      const fallback = n ? history10[n - 1].size : 'B';
      return {
        pick: fallback,
        trend: 'SUM: डेटा स्कैन हो रहा है...',
        detail: `5वाँ रिज़ल्ट चाहिए (अभी ${n}/5 मिले हैं)`,
        badgeText: 'WAIT',
        bCount,
        sCount,
        fifthIndex: -1,
      };
    }

    const pDigits = String(targetPer || '').replace(/\D/g, '');
    const pLast = pDigits ? Number(pDigits.slice(-1)) : 0;
    const fifthIndex = n - 5; // h10 is oldest -> newest, so n-5 is exact 5th last result
    const fifthItem = history10[fifthIndex];
    const fifthNum = Number(fifthItem.num);

    const rawSum = pLast + fifthNum;
    const single = singleDigit(rawSum);
    const pick = single >= 5 ? 'B' : 'S';
    const sideLabel = pick === 'B' ? 'BIG' : 'SMALL';
    const eqText = rawSum >= 10 ? `${pLast}+${fifthNum}=${rawSum}→${single}` : `${pLast}+${fifthNum}=${single}`;

    return {
      pick,
      trend: `➕ SUM (${eqText}) → ${sideLabel}`,
      detail: `पीरियड #${shortP(targetPer)}(${pLast}) + 5th #${shortP(fifthItem.period)}(${fifthNum}) = सिंगल ${single}`,
      badgeText: `SUM: ${single}`,
      bCount,
      sCount,
      fifthIndex,
    };
  }

  // DEFAULT: Existing 10-Period Trend Logic
  function analyze10Trend(history10) {
    const n = history10.length;
    if (n < 4) {
      const last = n ? history10[n - 1].size : 'B';
      return { pick: last, trend: 'Scanning...', detail: '10 period data load ho raha hai', badgeText: '55%', bCount: 0, sCount: 0, fifthIndex: -1 };
    }

    const seq = history10.map(x => x.size);
    const bCount = seq.filter(x => x === 'B').length;
    const sCount = n - bCount;
    const last = seq[n - 1];
    const prev1 = seq[n - 2];
    const prev2 = seq[n - 3];
    const opp = last === 'B' ? 'S' : 'B';
    const tail4 = seq.slice(-4).join('');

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

    if (tail4 === 'SSBB') {
      return {
        pick: 'B',
        trend: 'SSBB Pattern -> BIG',
        detail: 'Last 4 SSBB bana hai — BIG pakad kar chal rahe hain',
        badgeText: '82%',
        bCount, sCount, fifthIndex: -1,
      };
    }
    if (tail4 === 'BBSS') {
      return {
        pick: 'S',
        trend: 'BBSS Pattern -> SMALL',
        detail: 'Last 4 BBSS bana hai — SMALL pakad kar chal rahe hain',
        badgeText: '82%',
        bCount, sCount, fifthIndex: -1,
      };
    }

    if (tailStreak >= 7) {
      return {
        pick: opp,
        trend: `Reversal (${tailStreak}x Streak)`,
        detail: `Lagatar ${tailStreak} round ek side — ab opposite shift`,
        badgeText: '78%',
        bCount, sCount, fifthIndex: -1,
      };
    }

    if (tailStreak >= 2 && tailStreak <= 6) {
      return {
        pick: last,
        trend: `Straight (${tailStreak}x ${last === 'B' ? 'BIG' : 'SMALL'})`,
        detail: `Straight trend chal raha hai — ${last === 'B' ? 'BIG' : 'SMALL'} continue`,
        badgeText: Math.min(86, 68 + tailStreak * 3) + '%',
        bCount, sCount, fifthIndex: -1,
      };
    }

    if (last !== prev1 && prev1 !== prev2) {
      return {
        pick: opp,
        trend: `Opposite Zig-Zag (${flips}/9 Flips)`,
        detail: `Opposite pattern chal raha hai — next ${opp === 'B' ? 'BIG' : 'SMALL'}`,
        badgeText: Math.min(82, 65 + flips * 2) + '%',
        bCount, sCount, fifthIndex: -1,
      };
    }

    if (bScore >= sScore + 2) {
      return {
        pick: 'B',
        trend: `BIG Trend (${bCount}B/${sCount}S)`,
        detail: 'Last 10 periods mein BIG momentum strong hai',
        badgeText: '72%',
        bCount, sCount, fifthIndex: -1,
      };
    }
    if (sScore >= bScore + 2) {
      return {
        pick: 'S',
        trend: `SMALL Trend (${bCount}B/${sCount}S)`,
        detail: 'Last 10 periods mein SMALL momentum strong hai',
        badgeText: '72%',
        bCount, sCount, fifthIndex: -1,
      };
    }

    const rec3B = seq.slice(-3).filter(x => x === 'B').length;
    const momPick = rec3B >= 2 ? 'B' : 'S';
    return {
      pick: momPick,
      trend: `Wave (${bCount}B : ${sCount}S)`,
      detail: `Recent momentum ke hisab se ${momPick === 'B' ? 'BIG' : 'SMALL'}`,
      badgeText: '65%',
      bCount, sCount, fifthIndex: -1,
    };
  }

  function applyPredictionUI(h10, targetPer, updateLastPred) {
    if (!root || !h10 || !h10.length || !targetPer) return;

    const isSumMode = cfg.predMode === 'sum';
    const res = isSumMode ? analyzeSumLogic(h10, targetPer) : analyze10Trend(h10);
    const finalPick = (!isSumMode && state.triggeredPick) ? state.triggeredPick : res.pick;

    if (updateLastPred) {
      state.lastPred = { period: targetPer, pick: finalPick, blocked: state.waitingPattern };
    }

    const stripEl = document.getElementById('wg10-strip');
    if (stripEl) {
      stripEl.innerHTML = h10.map((item, idx) =>
        `<div class="wg10-chip ${item.size}${idx === res.fifthIndex ? ' fifth' : ''}"><span>${item.size}</span><small>${item.num}</small></div>`
      ).join('');
    }

    const ratioEl = document.getElementById('wg10-ratio');
    if (ratioEl) ratioEl.textContent = isSumMode ? 'MODE: SUM' : `${res.bCount}B/${res.sCount}S`;

    const tName = document.getElementById('wg10-tname');
    const tDesc = document.getElementById('wg10-tdesc');
    if (tName && tDesc) {
      if (state.waitingPattern) {
        tName.textContent = isSumMode ? `WAIT (3L) · ${res.trend}` : 'WAIT: 3B / 3S / SSBB / BBSS';
        tDesc.textContent = isSumMode ? res.detail : '3 Level loss ke baad pattern milne par Level 4 lagega';
      } else if (!isSumMode && state.triggeredPick) {
        tName.textContent = `LOCKED: ${finalPick === 'B' ? 'BIG' : 'SMALL'} (Pattern Hit)`;
        tDesc.textContent = res.detail;
      } else {
        tName.textContent = res.trend;
        tDesc.textContent = res.detail;
      }
    }

    const pickEl = document.getElementById('wg10-pick');
    if (pickEl) {
      pickEl.textContent = finalPick === 'B' ? 'BIG' : 'SMALL';
      pickEl.className = 'wg10-pick ' + finalPick;
    }

    const pillEl = document.getElementById('wg10-pill');
    if (pillEl) {
      pillEl.textContent = state.waitingPattern ? 'W' : finalPick;
      pillEl.style.color = state.waitingPattern ? '#fbbf24' : (finalPick === 'B' ? '#fbbf24' : '#38bdf8');
    }

    const confEl = document.getElementById('wg10-conf');
    if (confEl) {
      confEl.textContent = state.waitingPattern ? 'HOLD' : res.badgeText;
      confEl.style.color = state.waitingPattern ? '#fbbf24' : (isSumMode ? '#fde68a' : '#10b981');
    }
  }

  /* ===================== 3. VUE / VANT AUTO CLICKER ===================== */
  async function executeRealBet(pickSize, amount, targetPeriod, skipDelay) {
    const label = pickSize === 'B' ? 'BIG' : 'SMALL';
    try {
      if (!skipDelay) {
        const waitMs = randMs(2000, 5000);
        showToast(`Wait ${(waitMs / 1000).toFixed(1)}s before bet...`);
        await sleep(waitMs);
      }

      if (!state.pendingBet || state.pendingBet.period !== targetPeriod) return false;
      if (scrapeTimerSec() <= 5) {
        showToast('Time kam hai — bet skip');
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
        showToast(`${label} button nahi mila`);
        return false;
      }

      betBtn.click();
      await sleep(randMs(320, 680));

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

      await sleep(randMs(320, 680));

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
        showToast(`Bet Confirmed: Rs.${fmt(amount)} on ${label}`);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function placeBet(targetPeriod, pick, skipDelay) {
    if (state.lossLevel === 0 && state.sessionPool <= 0) {
      resetCyclePool();
    }
    const stake = currentStake();
    if (state.balance > 0 && stake > state.balance) {
      stopBot('Balance kam hai — Auto Bot ruka');
      return;
    }

    state.pendingBet = { period: targetPeriod, pick, stake, real: cfg.realMode };
    state.lastPred = { period: targetPeriod, pick, blocked: false };

    if (cfg.realMode) {
      executeRealBet(pick, stake, targetPeriod, skipDelay);
    } else {
      state.balance = +(state.balance - stake).toFixed(2);
      showToast(`Sim Bet (L${state.lossLevel + 1}): Rs.${fmt(stake)} on ${pick === 'B' ? 'BIG' : 'SMALL'}`);
    }
    renderUI();
  }

  function startBot() {
    if (state.running) return;
    if (state.lossLevel === 0) resetCyclePool();
    state.running = true;
    keepAwake(true);
    showToast(`Auto Bot Started (${cfg.predMode === 'sum' ? 'SUM' : '10P TREND'})`);
    renderUI();
  }

  function stopBot(reason) {
    state.running = false;
    keepAwake(false);
    if (reason) showToast(reason);
    renderUI();
  }

  /* ===================== 4. COMPACT FLOATING UI ===================== */
  function showToast(msg) {
    const t = document.getElementById('as-10p-toast');
    if (!t) return;
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._tid);
    t._tid = setTimeout(() => { t.style.opacity = '0'; }, 2400);
  }

  function mountUI() {
    if (document.getElementById('as-root') || !document.body) return;

    if (!document.getElementById('as-10p-style')) {
      const style = document.createElement('style');
      style.id = 'as-10p-style';
      style.textContent = `
        #as-root {
          position: fixed !important; top: 56px; right: 8px; width: 248px !important; max-height: 82vh;
          background: rgba(11, 16, 28, 0.95) !important; backdrop-filter: blur(10px);
          border: 1.5px solid #f59e0b !important; border-radius: 12px !important;
          color: #f8fafc !important; font-family: system-ui, -apple-system, sans-serif !important;
          z-index: 999999 !important; box-shadow: 0 8px 24px rgba(0,0,0,0.75) !important;
          user-select: none; overflow-y: auto; font-size: 10px !important; padding: 0 !important;
        }
        #as-root.as-hidden { display: none !important; }
        #as-root.min {
          width: 42px !important; height: 42px !important; border-radius: 50% !important; overflow: hidden !important;
          display: flex !important; align-items: center; justify-content: center;
        }
        #as-root.min .wg10-body { display: none !important; }
        #as-root:not(.min) .wg10-pill { display: none !important; }
        .wg10-pill {
          font-size: 18px; font-weight: 900; cursor: pointer;
          width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
        }
        .wg10-head {
          display: flex; align-items: center; justify-content: space-between; gap: 4px;
          padding: 5px 8px; background: linear-gradient(90deg, #1e293b, #0f172a);
          border-bottom: 1px solid rgba(245,158,11,0.3); cursor: move; touch-action: none;
        }
        .wg10-title { font-size: 10px; font-weight: 800; color: #fbbf24; flex: 1; white-space: nowrap; }
        .wg10-mode {
          padding: 1px 6px; border-radius: 99px; font-size: 8.5px; font-weight: 800;
          cursor: pointer; border: 1px solid rgba(255,255,255,0.2);
        }
        .wg10-mode.real { background: #ef4444; color: #fff; border-color: #ef4444; }
        .wg10-mode.sim { background: #334155; color: #cbd5e1; }
        .wg10-ibtn {
          background: rgba(255,255,255,0.1); border: none; color: #fff;
          width: 19px; height: 19px; border-radius: 5px; font-weight: bold; cursor: pointer; font-size: 11px;
        }
        .wg10-sec { padding: 6px 8px; }
        .wg10-meta { display: flex; justify-content: space-between; color: #94a3b8; margin-bottom: 4px; font-size: 9.5px; }
        .wg10-meta b { color: #fff; }
        .wg10-strip-lbl { font-size: 8.5px; color: #94a3b8; display: flex; justify-content: space-between; margin-bottom: 2px; }
        .wg10-strip { display: grid; grid-template-columns: repeat(10, 1fr); gap: 2px; margin-bottom: 5px; }
        .wg10-chip {
          height: 20px; border-radius: 4px; display: flex; flex-direction: column;
          align-items: center; justify-content: center; font-size: 8.5px; font-weight: 800;
        }
        .wg10-chip.B { background: rgba(245, 158, 11, 0.22); border: 1px solid #f59e0b; color: #fbbf24; }
        .wg10-chip.S { background: rgba(56, 189, 248, 0.22); border: 1px solid #38bdf8; color: #7dd3fc; }
        .wg10-chip.fifth { box-shadow: 0 0 0 1.5px #10b981; border-color: #10b981 !important; }
        .wg10-chip small { font-size: 7px; opacity: 0.85; line-height: 1; }
        .wg10-trendbox {
          background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08);
          border-radius: 7px; padding: 4px 6px; margin-bottom: 5px;
        }
        .wg10-tname { font-size: 10px; font-weight: 800; color: #34d399; margin-bottom: 1px; }
        .wg10-tdesc { font-size: 8.8px; color: #cbd5e1; line-height: 1.25; }
        .wg10-pred {
          display: flex; align-items: center; justify-content: space-between;
          background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(255,255,255,0.12);
          border-radius: 7px; padding: 4px 8px; margin-bottom: 5px;
        }
        .wg10-pick { font-size: 16px; font-weight: 900; letter-spacing: 0.5px; }
        .wg10-pick.B { color: #fbbf24; }
        .wg10-pick.S { color: #38bdf8; }
        .wg10-stats {
          display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px; margin-bottom: 5px;
        }
        .wg10-st {
          background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.07);
          border-radius: 6px; padding: 3px 2px; text-align: center;
        }
        .wg10-st small { display: block; font-size: 7.5px; color: #94a3b8; }
        .wg10-st b { font-size: 9.5px; color: #fff; }
        .wg10-btns { display: flex; gap: 3px; margin-bottom: 5px; }
        .wg10-btn {
          flex: 1.2; padding: 5px 2px; border-radius: 6px; border: none;
          font-size: 9px; font-weight: 800; cursor: pointer; color: #fff; white-space: nowrap;
        }
        .wg10-btn.start { background: linear-gradient(135deg, #10b981, #059669); }
        .wg10-btn.stop { background: linear-gradient(135deg, #ef4444, #dc2626); }
        .wg10-btn.once { background: #1e293b; border: 1px solid #38bdf8; color: #38bdf8; flex: 0.78; }
        .wg10-btn.sum-off { background: #1e293b; border: 1px solid #f59e0b; color: #fbbf24; flex: 0.85; }
        .wg10-btn.sum-on { background: linear-gradient(135deg, #f59e0b, #d97706); border: 1px solid #fde68a; color: #0f172a; flex: 0.85; }
        .wg10-btn.icon { background: #1e293b; border: 1px solid rgba(255,255,255,0.15); flex: 0.42; }
        .wg10-cfg {
          background: rgba(15, 23, 42, 0.96); border: 1px solid rgba(245,158,11,0.35);
          border-radius: 7px; padding: 6px; margin-bottom: 5px; display: none;
        }
        .wg10-cfg.open { display: block; }
        .wg10-cfg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; margin-bottom: 5px; }
        .wg10-cfg label { display: block; font-size: 8px; color: #94a3b8; margin-bottom: 1px; }
        .wg10-cfg input, .wg10-cfg select {
          width: 100%; background: #0f172a; border: 1px solid #334155; color: #fff;
          border-radius: 4px; padding: 3px 5px; font-size: 10px; box-sizing: border-box;
        }
        .wg10-plan-preview {
          font-size: 8.5px; color: #34d399; background: rgba(16,185,129,0.1);
          border: 1px solid rgba(16,185,129,0.25); border-radius: 5px;
          padding: 4px 5px; margin-bottom: 5px; line-height: 1.3;
        }
        .wg10-hist-head {
          display: flex; justify-content: space-between; align-items: center;
          padding: 3px 1px; color: #94a3b8; font-size: 9px; border-top: 1px solid rgba(255,255,255,0.08);
        }
        .wg10-tbl-wrap {
          max-height: 95px; overflow-y: auto; border: 1px solid rgba(255,255,255,0.08);
          border-radius: 6px; margin-top: 3px; background: rgba(9, 13, 22, 0.85);
        }
        .wg10-tbl { width: 100%; border-collapse: collapse; font-size: 9px; text-align: center; }
        .wg10-tbl th {
          position: sticky; top: 0; background: #1e293b; color: #fbbf24;
          padding: 3px 2px; font-weight: 700; border-bottom: 1px solid #334155;
        }
        .wg10-tbl td { padding: 3px 2px; border-bottom: 1px solid rgba(255,255,255,0.05); }
        .wg10-win { color: #10b981; font-weight: 800; }
        .wg10-loss { color: #ef4444; font-weight: 800; }
        #as-10p-toast {
          position: fixed; bottom: 70px; left: 50%; transform: translateX(-50%);
          background: rgba(15, 23, 42, 0.95); border: 1px solid #f59e0b; color: #fff;
          padding: 5px 12px; border-radius: 99px; font-size: 10px; font-weight: 700;
          z-index: 1000000; opacity: 0; transition: opacity 0.25s; pointer-events: none;
        }
      `;
      document.head.appendChild(style);
    }

    const savedPos = loadPos();
    root = document.createElement('div');
    root.id = 'as-root';
    if (minimized) root.classList.add('min');
    if (hidden) root.classList.add('as-hidden');
    if (savedPos) {
      root.style.left = savedPos.x + 'px';
      root.style.top = savedPos.y + 'px';
      root.style.right = 'auto';
    }

    root.innerHTML = `
      <div class="wg10-pill" id="wg10-pill">B</div>
      <div class="wg10-body">
        <div class="wg10-head" id="wg10-drag">
          <span class="wg10-title">📊 10P AUTO BOT</span>
          <span class="wg10-mode ${cfg.realMode ? 'real' : 'sim'}" id="wg10-mode">${cfg.realMode ? 'REAL' : 'SIM'}</span>
          <button class="wg10-ibtn" id="wg10-min">–</button>
        </div>
        <div class="wg10-sec">
          <div class="wg10-meta">
            <span>PER: <b id="wg10-per">#----</b></span>
            <span>TIME: <b id="wg10-tm">00:30</b></span>
          </div>

          <div class="wg10-strip-lbl"><span>LAST 10</span><span id="wg10-ratio">5B/5S</span></div>
          <div class="wg10-strip" id="wg10-strip"></div>

          <div class="wg10-trendbox">
            <div class="wg10-tname" id="wg10-tname">Scanning 10 periods...</div>
            <div class="wg10-tdesc" id="wg10-tdesc">Game data load ho raha hai</div>
          </div>

          <div class="wg10-pred">
            <div>
              <div style="font-size:8px;color:#94a3b8;">SIGNAL</div>
              <div class="wg10-pick B" id="wg10-pick">BIG</div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:8px;color:#94a3b8;" id="wg10-pooltag">POOL 50%: Rs.500</div>
              <b id="wg10-conf" style="font-size:11px;color:#10b981;">65%</b>
            </div>
          </div>

          <div class="wg10-stats">
            <div class="wg10-st"><small>BAL</small><b id="wg10-bal">Rs.1000</b></div>
            <div class="wg10-st"><small>BET</small><b id="wg10-bet">Rs.16</b></div>
            <div class="wg10-st"><small>P/L</small><b id="wg10-pnl">+Rs.0</b></div>
            <div class="wg10-st"><small id="wg10-lvllbl">LEVEL</small><b id="wg10-lvl">1/${cfg.lossLevels}</b></div>
          </div>

          <div class="wg10-btns">
            <button class="wg10-btn start" id="wg10-start">▶ START</button>
            <button class="wg10-btn once" id="wg10-once">ONCE</button>
            <button class="wg10-btn ${cfg.predMode === 'sum' ? 'sum-on' : 'sum-off'}" id="wg10-sumbtn" title="Period Last Digit + 5th Result Sum">SUM</button>
            <button class="wg10-btn icon" id="wg10-cfgbtn" title="Level Setup">⚙</button>
            <button class="wg10-btn icon" id="wg10-histbtn" title="History">📋</button>
          </div>

          <div class="wg10-cfg" id="wg10-cfg">
            <div class="wg10-cfg-grid">
              <div><label style="color:#34d399;">PLAYING AMT (%)</label><input type="number" id="in-playpct" min="5" max="100" value="${cfg.playPct}"></div>
              <div><label style="color:#34d399;">TOTAL LEVELS</label><input type="number" id="in-lvl" min="1" max="15" value="${cfg.lossLevels}"></div>
              <div>
                <label>MULTIPLIER</label>
                <select id="in-mult">
                  <option value="2" ${cfg.mult === 2 ? 'selected' : ''}>2X</option>
                  <option value="3" ${cfg.mult === 3 ? 'selected' : ''}>3X</option>
                </select>
              </div>
              <div><label>TARGET PROFIT (Rs)</label><input type="number" id="in-target" value="${cfg.targetProfit}"></div>
            </div>
            <div class="wg10-plan-preview" id="wg10-plan-preview"></div>
            <div style="display:flex;gap:4px;">
              <button class="wg10-btn start" id="wg10-savecfg" style="padding:4px;">SAVE</button>
              <button class="wg10-btn stop" id="wg10-reset" style="padding:4px;">RESET</button>
            </div>
          </div>

          <div class="wg10-hist-head">
            <span id="wg10-wl">ACC: 0W/0L (0%)</span>
            <span id="wg10-togglehist" style="color:#fbbf24;cursor:pointer;font-weight:700;">HIDE ▲</span>
          </div>
          <div class="wg10-tbl-wrap" id="wg10-tblwrap">
            <table class="wg10-tbl">
              <thead>
                <tr><th>PER</th><th>SIG</th><th>RES</th><th>BET</th><th>W/L</th></tr>
              </thead>
              <tbody id="wg10-tbody">
                <tr><td colspan="5" style="color:#64748b;padding:8px;">Intezaar...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    if (!document.getElementById('as-10p-toast')) {
      const toast = document.createElement('div');
      toast.id = 'as-10p-toast';
      document.body.appendChild(toast);
    }

    resetCyclePool();
    bindEvents();
    makeDraggable(root);
    updatePlanPreview();
    renderUI();
  }

  function updatePlanPreview() {
    const el = document.getElementById('wg10-plan-preview');
    if (!el) return;
    const pct = Math.min(100, Math.max(1, Number(document.getElementById('in-playpct')?.value) || cfg.playPct));
    const lvls = Math.min(15, Math.max(1, Number(document.getElementById('in-lvl')?.value) || cfg.lossLevels));
    const mult = Number(document.getElementById('in-mult')?.value) || cfg.mult;
    const pool = Math.round((state.balance * pct) / 100);
    const plan = getLevelPlan(pool, lvls, mult);
    el.innerHTML = `Pool (${pct}% of Rs.${fmt(state.balance)}) = <b>Rs.${fmt(pool)}</b><br>Levels: ${plan.map(x => 'Rs.' + x).join(' → ')}`;
  }

  function bindEvents() {
    document.getElementById('wg10-min').addEventListener('click', () => {
      minimized = true;
      root.classList.add('min');
    });

    document.getElementById('wg10-mode').addEventListener('click', () => {
      cfg.realMode = !cfg.realMode;
      saveCfg(cfg);
      if (!cfg.realMode) state.balance = cfg.simBalance;
      resetCyclePool();
      showToast(cfg.realMode ? 'REAL AUTO-BET ON' : 'SIM TEST MODE ON');
      renderUI();
    });

    document.getElementById('wg10-start').addEventListener('click', () => {
      state.running ? stopBot('Auto Bot Stopped') : startBot();
    });

    document.getElementById('wg10-once').addEventListener('click', () => {
      if (!state.lastPred) return showToast('Data load hone dein...');
      if (state.pendingBet && state.pendingBet.period === state.lastPred.period) {
        return showToast('Pehle se bet lagi hai');
      }
      placeBet(state.lastPred.period, state.lastPred.pick, true);
    });

    document.getElementById('wg10-sumbtn').addEventListener('click', () => {
      cfg.predMode = cfg.predMode === 'sum' ? 'trend' : 'sum';
      state.triggeredPick = null;
      saveCfg(cfg);

      const hasActiveBetOnCurrent = state.pendingBet && state.pendingBet.period === state.lastTargetPer;
      if (state.lastH10.length > 0 && state.lastTargetPer) {
        applyPredictionUI(state.lastH10, state.lastTargetPer, !hasActiveBetOnCurrent);
      }

      if (cfg.predMode === 'sum') {
        showToast(hasActiveBetOnCurrent ? 'SUM ON (बेट के बाद लागू होगा)' : '➕ SUM मोड चालू (Period + 5th Result)');
      } else {
        showToast('📊 पुराना 10P Trend मोड चालू');
      }
      renderUI();
    });

    document.getElementById('wg10-cfgbtn').addEventListener('click', () => {
      showSettings = !showSettings;
      document.getElementById('wg10-cfg').classList.toggle('open', showSettings);
      if (showSettings) updatePlanPreview();
    });

    ['in-playpct', 'in-lvl', 'in-mult'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('input', updatePlanPreview);
    });

    document.getElementById('wg10-savecfg').addEventListener('click', () => {
      cfg.playPct = Math.min(100, Math.max(1, Number(document.getElementById('in-playpct').value) || 50));
      cfg.lossLevels = Math.min(15, Math.max(1, Number(document.getElementById('in-lvl').value) || 5));
      cfg.mult = Number(document.getElementById('in-mult').value) || 2;
      cfg.targetProfit = Math.max(10, Number(document.getElementById('in-target').value) || 500);
      saveCfg(cfg);
      resetCyclePool();
      showSettings = false;
      document.getElementById('wg10-cfg').classList.remove('open');
      showToast(`Saved: ${cfg.playPct}% Pool -> ${cfg.lossLevels} Levels`);
      renderUI();
    });

    document.getElementById('wg10-reset').addEventListener('click', () => {
      stopBot();
      state.pnl = 0;
      state.wins = 0;
      state.losses = 0;
      state.pendingBet = null;
      state.historyLog = [];
      if (!cfg.realMode) state.balance = cfg.simBalance;
      resetCyclePool();
      showToast('Reset Done');
      renderUI();
    });

    const toggleHistFn = () => {
      showHistory = !showHistory;
      document.getElementById('wg10-tblwrap').style.display = showHistory ? 'block' : 'none';
      document.getElementById('wg10-togglehist').textContent = showHistory ? 'HIDE ▲' : 'SHOW ▼';
    };
    document.getElementById('wg10-histbtn').addEventListener('click', toggleHistFn);
    document.getElementById('wg10-togglehist').addEventListener('click', toggleHistFn);
  }

  function makeDraggable(el) {
    const handle = document.getElementById('wg10-drag');
    const pill = document.getElementById('wg10-pill');
    let sx, sy, ox, oy, moved = false, active = false, fromPill = false;

    const onDown = (e, isPill) => {
      if (e.target.closest('button, .wg10-mode')) return;
      active = true; moved = false; fromPill = isPill;
      sx = e.clientX; sy = e.clientY;
      const r = el.getBoundingClientRect();
      ox = r.left; oy = r.top;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
    };

    handle.addEventListener('pointerdown', e => onDown(e, false));
    pill.addEventListener('pointerdown', e => onDown(e, true));

    window.addEventListener('pointermove', e => {
      if (!active) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) + Math.abs(dy) > 5) moved = true;
      if (!moved) return;
      const x = Math.min(Math.max(0, ox + dx), window.innerWidth - el.offsetWidth);
      const y = Math.min(Math.max(0, oy + dy), window.innerHeight - Math.min(el.offsetHeight, 50));
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.right = 'auto';
    });

    window.addEventListener('pointerup', () => {
      if (!active) return;
      active = false;
      if (moved) {
        savePos({ x: parseInt(el.style.left, 10) || 0, y: parseInt(el.style.top, 10) || 0 });
      } else if (fromPill) {
        minimized = false;
        el.classList.remove('min');
      }
    });
  }

  function renderUI() {
    if (!root) return;

    const modeEl = document.getElementById('wg10-mode');
    modeEl.textContent = cfg.realMode ? 'REAL' : 'SIM';
    modeEl.className = 'wg10-mode ' + (cfg.realMode ? 'real' : 'sim');

    const sumBtn = document.getElementById('wg10-sumbtn');
    if (sumBtn) {
      const isSum = cfg.predMode === 'sum';
      sumBtn.className = 'wg10-btn ' + (isSum ? 'sum-on' : 'sum-off');
      sumBtn.textContent = isSum ? 'SUM ✓' : 'SUM';
    }

    document.getElementById('wg10-bal').textContent = 'Rs.' + fmt(state.balance);
    document.getElementById('wg10-bet').textContent = state.waitingPattern
      ? 'WAIT'
      : 'Rs.' + fmt(state.pendingBet ? state.pendingBet.stake : currentStake());

    const pnlEl = document.getElementById('wg10-pnl');
    pnlEl.textContent = (state.pnl >= 0 ? '+Rs.' : '-Rs.') + fmt(Math.abs(state.pnl));
    pnlEl.style.color = state.pnl > 0 ? '#10b981' : state.pnl < 0 ? '#ef4444' : '#fff';

    const poolTag = document.getElementById('wg10-pooltag');
    const lvlLbl = document.getElementById('wg10-lvllbl');
    const lvlVal = document.getElementById('wg10-lvl');

    if (state.waitingPattern) {
      poolTag.textContent = 'WAIT: 3B/3S/SSBB/BBSS';
      poolTag.style.color = '#fbbf24';
      lvlLbl.textContent = 'STATUS';
      lvlLbl.style.color = '#fbbf24';
      lvlVal.textContent = `L${state.lossLevel + 1} WAIT`;
      lvlVal.style.color = '#fbbf24';
    } else {
      poolTag.textContent = `POOL ${cfg.playPct}%: Rs.${fmt(state.sessionPool)}`;
      poolTag.style.color = '#34d399';
      lvlLbl.textContent = 'LEVEL';
      lvlLbl.style.color = '#94a3b8';
      lvlVal.textContent = `${state.lossLevel + 1}/${cfg.lossLevels}`;
      lvlVal.style.color = '#fff';
    }

    const startBtn = document.getElementById('wg10-start');
    startBtn.textContent = state.running ? '■ STOP' : '▶ START';
    startBtn.className = 'wg10-btn ' + (state.running ? 'stop' : 'start');

    const total = state.wins + state.losses;
    const pct = total ? Math.round((state.wins / total) * 100) : 0;
    document.getElementById('wg10-wl').textContent = `ACC: ${state.wins}W/${state.losses}L (${pct}%)`;

    const tbody = document.getElementById('wg10-tbody');
    if (state.historyLog.length > 0) {
      tbody.innerHTML = state.historyLog.map(row => `
        <tr>
          <td>#${shortP(row.period)}</td>
          <td style="color:${row.pick === 'B' ? '#fbbf24' : '#38bdf8'};font-weight:700;">${row.pick}</td>
          <td>${row.resNum}(${row.resSize})</td>
          <td>${row.isBet ? 'Rs.' + fmt(row.stake) : 'WAIT'}</td>
          <td class="${row.won ? 'wg10-win' : 'wg10-loss'}">${row.won ? 'WIN' : 'LOSS'}</td>
        </tr>
      `).join('');
    }
  }

  /* ===================== 5. MAIN LOOP ===================== */
  function updateLoop() {
    const allFound = scrapeAllRows();
    if (allFound.length === 0) return;

    if (!root) mountUI();

    if (cfg.realMode) {
      const liveBal = scrapeBalance();
      if (liveBal !== null) {
        const hadZero = state.balance <= 0;
        state.balance = liveBal;
        if (hadZero && state.lossLevel === 0) resetCyclePool();
      }
    }

    const newest = allFound[0];
    const h10 = allFound.slice(0, 10).reverse(); // oldest -> newest
    const targetPer = nextPeriod(newest.period);
    const secLeft = scrapeTimerSec();

    state.lastH10 = h10;
    state.lastTargetPer = targetPer;

    // 1. Settle Active Bet OR Passive Prediction
    let settled = false;
    if (state.pendingBet && gtePeriod(newest.period, state.pendingBet.period)) {
      const matched = allFound.find(x => x.period === state.pendingBet.period);
      if (matched) {
        const b = state.pendingBet;
        const won = b.pick === matched.size;
        if (won) {
          const profit = +(b.stake * 0.96).toFixed(2);
          if (!b.real) state.balance = +(state.balance + b.stake + profit).toFixed(2);
          state.pnl = +(state.pnl + profit).toFixed(2);
          state.wins++;

          resetCyclePool();
          showToast(`WIN! Pool reset on Rs.${fmt(state.balance)} -> Rs.${fmt(state.sessionPool)}`);
        } else {
          state.pnl = +(state.pnl - b.stake).toFixed(2);
          state.losses++;
          state.lossLevel++;
          state.triggeredPick = null;

          if (state.lossLevel === 3 && cfg.lossLevels > 3) {
            state.waitingPattern = true;
            showToast('3 Level Loss -> Waiting for 3B / 3S / SSBB / BBSS...');
          } else if (state.lossLevel >= cfg.lossLevels) {
            resetCyclePool();
            stopBot(`${cfg.lossLevels} Levels pure — ${cfg.playPct}% Pool complete (Auto Stop)`);
          }
        }
        state.historyLog.unshift({
          period: matched.period,
          pick: b.pick,
          resNum: matched.num,
          resSize: matched.size,
          stake: b.stake,
          won,
          isBet: true,
        });
        if (state.historyLog.length > 50) state.historyLog.pop();
        settled = true;
      }
      state.pendingBet = null;
      state.lastPred = null;
    }

    if (!settled && state.lastPred && gtePeriod(newest.period, state.lastPred.period)) {
      const matched = allFound.find(x => x.period === state.lastPred.period);
      if (matched) {
        const won = state.lastPred.pick === matched.size;
        if (won) state.wins++;
        else state.losses++;
        state.historyLog.unshift({
          period: matched.period,
          pick: state.lastPred.pick,
          resNum: matched.num,
          resSize: matched.size,
          stake: 0,
          won,
          isBet: false,
        });
        if (state.historyLog.length > 50) state.historyLog.pop();
      }
      state.lastPred = null;
    }

    // 2. Analyze New Period Prediction
    if (state.lastAnalyzedPeriod !== newest.period) {
      state.lastAnalyzedPeriod = newest.period;

      if (state.waitingPattern) {
        const trig = checkWaitTriggerPattern(h10);
        if (trig) {
          state.waitingPattern = false;
          state.triggeredPick = cfg.predMode === 'trend' ? trig.pick : null;
          showToast(`Pattern Matched (${trig.label}) -> Resuming L${state.lossLevel + 1}!`);
        }
      }

      applyPredictionUI(h10, targetPer, true);

      if (state.running && state.pnl >= cfg.targetProfit) {
        stopBot(`Target Rs.${fmt(cfg.targetProfit)} pura — Auto Stop!`);
      }
    }

    // 3. Auto-Bet Trigger (10s elapsed, >7s remaining, and NOT in pattern wait)
    const elapsed = cfg.roundSec - secLeft;
    if (state.running && state.lastPred && !state.lastPred.blocked && !state.pendingBet && elapsed >= 10 && secLeft > 7) {
      placeBet(targetPer, state.lastPred.pick, false);
    }

    document.getElementById('wg10-per').textContent = '#' + shortP(targetPer);
    const mm = String(Math.floor(secLeft / 60)).padStart(2, '0');
    const ss = String(secLeft % 60).padStart(2, '0');
    document.getElementById('wg10-tm').textContent = `${mm}:${ss}`;

    renderUI();
  }

  function boot() {
    mountUI();
    clearInterval(loopTimer);
    loopTimer = setInterval(updateLoop, 900);
  }

  window.ASOverlay = {
    togglePanel: () => {
      hidden = !hidden;
      if (root) root.classList.toggle('as-hidden', hidden);
    },
    start: () => startBot(),
    stop: () => stopBot('Auto Bot Stopped'),
    betOnce: () => {
      if (state.lastPred && (!state.pendingBet || state.pendingBet.period !== state.lastPred.period)) {
        placeBet(state.lastPred.period, state.lastPred.pick, true);
      }
    },
    setSource: () => {},
    _remount: () => mountUI(),
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
