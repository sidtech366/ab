/*
 * VIP Auto Bot – Live DOM Scraper, Digit-8 High Confirmation, Passive Tracker & Dragon 50% Recovery
 * Modules: Config, Store, LiveSource, AutoClicker, Strategies, Engine, Calc, UI
 * Public API: window.ASOverlay.{togglePanel, start, stop, betOnce}
 */
(function () {
  'use strict';

  if (window.ASOverlay) {
    if (!document.getElementById('as-root')) window.ASOverlay._remount();
    return;
  }

  /* ============================ Config ============================ */
  const Config = {
    PAYOUT: 0.96,
    SCAN_MS: 800,
    MIN_ELAPSED_SEC: 10,    // 10 सेकंड के पहले बेट नहीं लगेगा
    BET_DELAY_MIN: 2000,    // 10s के बाद रैंडम वेट मिनिमम: 2 सेकंड
    BET_DELAY_MAX: 5000,    // 10s के बाद रैंडम वेट मैक्सिमम: 5 सेकंड
    HISTORY_KEEP: 200,
    LS_SETTINGS: 'as_settings_v2',
    LS_POS: 'as_pos_v1',
    LS_UI: 'as_ui_v1',
    ROW_RE: /(20\d{10,})\s+(\d)\s+(Big|Small)/gi,
    BAL_RE: /[₹]\s*([\d,]+\.?\d*)/,
  };

  /* ============================ Store ============================= */
  const DEFAULTS = {
    strategy: 'dragon',
    target: 1000,
    baseStake: 10,
    levels: 3,
    mult: 2,
    roundSec: 30,
    realMode: true,
    startBalance: 1000,
  };

  const Store = {
    load(key, def) {
      try {
        const v = JSON.parse(localStorage.getItem(key));
        return v == null ? def : Object.assign(Array.isArray(def) ? [] : {}, def, v);
      } catch (e) { return def; }
    },
    save(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} },
    settings() { return Store.load(Config.LS_SETTINGS, Object.assign({}, DEFAULTS)); },
  };

  /* ============================ Helpers =========================== */
  const randMs = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nextPeriodStr = p => {
    try { return (BigInt(p) + 1n).toString(); }
    catch (e) { return String(Number(p) + 1); }
  };
  const shortPer = p => (p && String(p).length > 4 ? String(p).slice(-4) : String(p || '0000'));
  const digitalRoot = str => {
    const sum = String(str).split('').reduce((a, c) => a + (/\d/.test(c) ? +c : 0), 0);
    return sum === 0 ? 0 : 1 + ((sum - 1) % 9);
  };

  function getDigit8Info(targetPeriod) {
    const pStr = String(targetPeriod || '').replace(/\D/g, '');
    const fullRoot = pStr ? digitalRoot(pStr) : 0;
    const last8Str = pStr.length >= 8 ? pStr.slice(-8) : pStr;
    const last8Root = last8Str ? digitalRoot(last8Str) : 0;

    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const timeRoot = digitalRoot(hhmm);

    const matched = [];
    if (fullRoot === 8) matched.push('Full Period=8');
    if (last8Root === 8) matched.push('Last 8 Digits=8');
    if (timeRoot === 8) matched.push('Time=8');

    return {
      fullRoot,
      last8Root,
      timeRoot,
      isHigh: matched.length > 0,
      matchedText: matched.join(' & '),
    };
  }

  /* ========================== LiveSource ========================== */
  const LiveSource = {
    _timer: null,
    latestPeriod: null,
    targetPeriod: null,
    secondsLeft: 30,
    roundSec: 30,
    onTick: () => {},
    onRows: () => {},

    start(roundSec) {
      this.roundSec = roundSec || 30;
      clearInterval(this._timer);
      this._timer = setInterval(() => this._scan(), Config.SCAN_MS);
      this._scan();
    },

    setRoundSec(s) { this.roundSec = s || 30; },

    scrapeBalance() {
      if (!document.body) return null;
      const text = document.body.innerText || '';
      const m = text.match(Config.BAL_RE);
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
    },

    scrapeTimer() {
      const timeEl = document.querySelector('.TimeLeft__C-time, [class*="TimeLeft"], #timer');
      if (timeEl) {
        const digits = (timeEl.innerText || '').replace(/[^\d]/g, '');
        if (digits.length >= 4) {
          const mm = parseInt(digits.slice(-4, -2), 10) || 0;
          const ss = parseInt(digits.slice(-2), 10) || 0;
          const total = mm * 60 + ss;
          if (total >= 0 && total <= 300) return total;
        }
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return this.roundSec - (nowSec % this.roundSec);
    },

    scrapeRows() {
      if (!document.body) return [];
      const text = document.body.innerText || '';
      const rows = [];
      const seen = new Set();
      let m;
      Config.ROW_RE.lastIndex = 0;
      while ((m = Config.ROW_RE.exec(text)) !== null) {
        if (!seen.has(m[1])) {
          seen.add(m[1]);
          rows.push({
            period: m[1],
            num: parseInt(m[2], 10),
            size: m[3].toUpperCase() === 'BIG' ? 'B' : 'S',
          });
        }
      }
      rows.sort((a, b) => {
        try { return BigInt(b.period) > BigInt(a.period) ? 1 : -1; }
        catch (e) { return b.period > a.period ? 1 : -1; }
      });
      return rows;
    },

    _scan() {
      try {
        this.secondsLeft = this.scrapeTimer();
        const rows = this.scrapeRows();
        if (rows.length > 0) {
          this.latestPeriod = rows[0].period;
          this.targetPeriod = nextPeriodStr(rows[0].period);
          this.onRows(rows);
        }
        this.onTick(this.secondsLeft, this.targetPeriod || '----');
      } catch (e) {}
    },
  };

  /* ========================== AutoClicker ========================= */
  const AutoClicker = {
    async placeBet(pickSize, amount, targetPeriod, skipDelay) {
      const label = pickSize === 'B' ? 'BIG' : 'SMALL';
      try {
        if (!skipDelay) {
          const waitMs = randMs(Config.BET_DELAY_MIN, Config.BET_DELAY_MAX);
          UI.toast(`⏳ ${(waitMs / 1000).toFixed(1)}s वेट के बाद बेट…`);
          await sleep(waitMs);
        }

        if (!Engine.pending || Engine.pending.period !== targetPeriod) return false;
        if (LiveSource.secondsLeft <= 5) {
          UI.toast('समय कम है — बेट स्किप');
          return false;
        }

        const sel = pickSize === 'B' ? '.Betting__C-foot-b, .bbig' : '.Betting__C-foot-s, .bsm';
        let betBtn = document.querySelector(sel);
        if (!betBtn) {
          const all = document.querySelectorAll('div, button');
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (el.closest('#as-root, #as-modal')) continue;
            if (el.innerText && el.innerText.trim().toUpperCase() === label && el.offsetHeight > 10) {
              betBtn = el;
              break;
            }
          }
        }
        if (!betBtn) {
          UI.toast(`${label} बटन नहीं मिला`);
          return false;
        }

        betBtn.click();
        await sleep(randMs(320, 720));

        const inputs = document.querySelectorAll('input.van-stepper__input, input[type="tel"], input[type="number"], input');
        let activeInput = null;
        for (let i = 0; i < inputs.length; i++) {
          const inp = inputs[i];
          if (inp.closest('#as-root, #as-modal')) continue;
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

        await sleep(randMs(320, 720));

        const btns = document.querySelectorAll('.but-amount, .van-button--normal, button, div[class*="confirm"]');
        let confirmBtn = null;
        for (let i = 0; i < btns.length; i++) {
          const b = btns[i];
          if (b.closest('#as-root, #as-modal')) continue;
          const txt = (b.innerText || '').toLowerCase();
          if (b.offsetParent !== null && (txt.includes('total amount') || txt.includes('confirm') || b.classList.contains('but-amount'))) {
            confirmBtn = b;
            break;
          }
        }

        if (confirmBtn) {
          confirmBtn.click();
          UI.toast(`Bet Confirmed: ₹${fmt(amount)} on ${label}!`);
          return true;
        }
      } catch (e) {}
      return false;
    },
  };

  /* ========================== Strategies ========================== */
  const FRIENDS = {
    1: [2, 3, 5, 9], 2: [1, 3, 5],    3: [1, 2, 5, 9],
    4: [5, 6, 8],    5: [1, 2, 4, 6], 6: [4, 5, 7, 8],
    7: [2, 4, 6, 8], 8: [4, 5, 6, 7], 9: [1, 2, 3, 5],
  };

  const Strategies = {
    dragon: {
      name: 'Dragon Strategy (Streak AI)',
      desc: 'Auto-Wait on Max Loss + 50% Streak Recovery',
      pick: (h) => ({ size: h.length ? h[h.length - 1].size : 'B', conf: 68 }),
    },
    neural: {
      name: 'AI Neural Predictor',
      desc: '4-Layer Ensemble (Pattern + Markov + Parity)',
      pick: (h) => {
        if (h.length < 3) return { size: h.length ? h[h.length - 1].size : 'B', conf: 58 };
        const t1 = h[h.length - 1].size, t2 = h[h.length - 2].size;
        let bCount = 0, sCount = 0;
        for (let i = 1; i < h.length - 2; i++) {
          if (h[i].size === t1 && h[i - 1].size === t2) {
            if (h[i + 1].size === 'B') bCount++;
            else sCount++;
          }
        }
        if (bCount !== sCount) {
          const total = bCount + sCount;
          const winSide = bCount > sCount ? 'B' : 'S';
          const conf = Math.min(82, Math.round(55 + (Math.abs(bCount - sCount) / total) * 25));
          return { size: winSide, conf };
        }
        const sum = (h[h.length - 1].num + h[h.length - 2].num) % 10;
        return { size: sum >= 5 ? 'B' : 'S', conf: 62 };
      },
    },
    master: {
      name: 'Master Bot (Alternation AI)',
      desc: '2-Streak Flip & Ping-Pong Reversals',
      pick: (h) => {
        if (h.length < 2) return { size: 'S', conf: 60 };
        const p1 = h[h.length - 1].size;
        const p2 = h[h.length - 2].size;
        const next = p1 === p2 ? (p1 === 'B' ? 'S' : 'B') : p1;
        return { size: next, conf: 64 };
      },
    },
    universal: {
      name: 'Universal Bot (Digital Root AI)',
      desc: 'Period Modulo & Planet Digital Root Formula',
      pick: (h, targetPeriod) => {
        const d = new Date();
        const base = digitalRoot(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`);
        const root = digitalRoot(String(targetPeriod || '0').slice(-5));
        const isFriend = (FRIENDS[base] || []).includes(root);
        const lastSize = h.length ? h[h.length - 1].size : 'B';
        const size = isFriend ? (root >= 5 ? 'B' : 'S') : lastSize;
        return { size, conf: isFriend ? 70 : 59 };
      },
    },
  };

  /* ============================ Engine ============================ */
  const Engine = {
    s: Store.settings(),
    history: [],        // oldest -> newest
    outcomes: [],       // 'W' | 'L' | 'S'
    running: false,
    pending: null,      // active bet: {period, pick, stake, real}
    lastPred: null,     // passive prediction tracker: {period, pick}
    level: 0,
    balance: 0,
    pnl: 0,
    wins: 0,
    losses: 0,
    lastBanner: null,
    currentPick: 'B',
    currentConf: 60,
    digit8: getDigit8Info(null),
    lastSettledPeriod: null,

    // Dragon Streak Recovery State
    waitingStreak: false,
    inRecovery: false,
    lossPool: 0,
    recoveryBase: 0,

    init() {
      this.balance = Number(this.s.startBalance);
      LiveSource.onTick = (sec, period) => {
        this._maybeAutoBet(period);
        UI.tick(sec, period);
      };
      LiveSource.onRows = rows => this._onRows(rows);
      LiveSource.start(Number(this.s.roundSec));
      this._refreshPick();
    },

    activeBaseStake() {
      return (this.inRecovery && this.recoveryBase > 0) ? this.recoveryBase : Number(this.s.baseStake);
    },

    stake() {
      return Math.round(this.activeBaseStake() * Math.pow(this.s.mult, this.level) * 100) / 100;
    },

    _refreshPick() {
      const strat = Strategies[this.s.strategy] || Strategies.dragon;
      const res = strat.pick(this.history, LiveSource.targetPeriod);
      const d8 = getDigit8Info(LiveSource.targetPeriod);
      this.digit8 = d8;
      this.currentPick = res.size;
      this.currentConf = d8.isHigh ? Math.min(95, Math.max(90, res.conf + 24)) : res.conf;
    },

    start() {
      if (this.running) return;
      this.running = true;
      keepAwake(true);
      UI.toast(this.s.realMode ? 'AUTO BOT STARTED (REAL)' : 'SIM BOT STARTED');
      UI.render();
    },

    stop(reason) {
      this.running = false;
      keepAwake(false);
      if (reason) UI.toast(reason);
      UI.render();
    },

    betOnce() {
      if (!LiveSource.targetPeriod) return UI.toast('गेम डेटा लोड होने दें…');
      if (this.pending && this.pending.period === LiveSource.targetPeriod) {
        return UI.toast('इस पीरियड पर पहले से बेट लगी है');
      }
      this._place(LiveSource.targetPeriod, true);
    },

    _maybeAutoBet(targetPeriod) {
      if (!this.running || !targetPeriod || targetPeriod === '----') return;
      if (this.waitingStreak) return;
      if (this.pending && this.pending.period === targetPeriod) return;

      const elapsed = LiveSource.roundSec - LiveSource.secondsLeft;
      if (elapsed >= Config.MIN_ELAPSED_SEC && LiveSource.secondsLeft > 7) {
        this._place(targetPeriod, false);
      }
    },

    _place(period, skipDelay) {
      const stake = this.stake();
      if (this.balance > 0 && stake > this.balance) {
        this.stop('बैलेंस कम — बॉट रुका');
        return;
      }
      this._refreshPick();
      const pick = this.currentPick;
      this.pending = { period, pick, stake, real: !!this.s.realMode };
      this.lastPred = { period, pick };

      if (this.s.realMode) {
        AutoClicker.placeBet(pick, stake, period, skipDelay);
      } else {
        this.balance -= stake;
        UI.toast(`Sim bet: ₹${fmt(stake)} on ${pick === 'B' ? 'BIG' : 'SMALL'}`);
      }
      UI.render();
    },

    _onRows(scrapedNewestFirst) {
      if (this.s.realMode) {
        const liveBal = LiveSource.scrapeBalance();
        if (liveBal !== null) this.balance = liveBal;
      }

      const newest = scrapedNewestFirst[0];
      if (!newest) return;

      const isNewPeriod = !this.lastSettledPeriod || this._gt(newest.period, this.lastSettledPeriod);

      const ordered = scrapedNewestFirst.slice().reverse();
      ordered.forEach(r => {
        if (!this.history.some(h => h.period === r.period)) {
          this.history.push(r);
        }
      });
      if (this.history.length > Config.HISTORY_KEEP) {
        this.history = this.history.slice(-Config.HISTORY_KEEP);
      }

      let settledViaBet = false;

      // 1. Settle Active Bet
      if (this.pending && this._gte(newest.period, this.pending.period)) {
        const matched = scrapedNewestFirst.find(r => r.period === this.pending.period) ||
                        this.history.find(r => r.period === this.pending.period);
        if (matched) {
          const p = this.pending;
          const win = p.pick === matched.size;
          if (win) {
            const profit = p.stake * Config.PAYOUT;
            if (!p.real) this.balance += p.stake + profit;
            this.pnl += profit;
            this.wins += 1;
            this.level = 0;

            if (this.lossPool > 0) {
              this.lossPool = Math.max(0, +(this.lossPool - profit).toFixed(2));
              if (this.lossPool <= 0) {
                this.inRecovery = false;
                this.recoveryBase = 0;
                this.lossPool = 0;
                UI.toast(`✅ लॉस रिकवर! बेस बेट वापस ₹${fmt(this.s.baseStake)}`);
              }
            }

            this.lastBanner = {
              win: true,
              text: `#${shortPer(matched.period)} → ${matched.num} ${matched.size === 'B' ? 'BIG' : 'SMALL'}: WIN +₹${fmt(profit)}`,
            };
          } else {
            this.pnl -= p.stake;
            this.losses += 1;
            this.level += 1;
            this.lossPool = +(this.lossPool + p.stake).toFixed(2);

            this.lastBanner = {
              win: false,
              text: `#${shortPer(matched.period)} → ${matched.num} ${matched.size === 'B' ? 'BIG' : 'SMALL'}: LOSS −₹${fmt(p.stake)}`,
            };

            if (this.level >= this.s.levels) {
              this.level = 0;
              if (this.s.strategy === 'dragon') {
                this.waitingStreak = true;
                const next50 = Math.max(1, Math.round(this.lossPool * 0.5));
                UI.toast(`🐉 ${this.s.levels} लेवल लॉस! स्ट्रीक का इंतज़ार (अगला बेस ₹${next50})`);
              } else {
                this.stop(`${this.s.levels} लेवल पूरे हुए — सेफ्टी स्टॉप`);
              }
            }
          }
          this._pushOutcome(win ? 'W' : 'L');
          settledViaBet = true;
        }
        if (this.lastPred && this.lastPred.period === this.pending.period) {
          this.lastPred = null;
        }
        this.pending = null;
      }

      // 2. Settle Passive Prediction
      if (!settledViaBet && this.lastPred && this._gte(newest.period, this.lastPred.period)) {
        const matched = scrapedNewestFirst.find(r => r.period === this.lastPred.period) ||
                        this.history.find(r => r.period === this.lastPred.period);
        if (matched) {
          const win = this.lastPred.pick === matched.size;
          if (win) this.wins += 1;
          else this.losses += 1;
          this._pushOutcome(win ? 'W' : 'L');
          this.lastBanner = {
            win,
            text: `#${shortPer(matched.period)} → ${matched.num} ${matched.size === 'B' ? 'BIG' : 'SMALL'}: ${win ? 'PRED WIN ✓' : 'PRED LOSS ✗'}`,
          };
        }
        this.lastPred = null;
      }

      // 3. Check Streak Detection if in Dragon Wait Mode
      if (isNewPeriod && this.waitingStreak && this.history.length >= 2) {
        const hLen = this.history.length;
        const r1 = this.history[hLen - 1].size;
        const r2 = this.history[hLen - 2].size;
        if (r1 === r2) {
          this.waitingStreak = false;
          this.inRecovery = true;
          this.recoveryBase = Math.max(1, Math.round(this.lossPool * 0.5));
          this.level = 0;
          UI.toast(`🐉 स्ट्रीक आ गई (${r1 === 'B' ? 'BIG' : 'SMALL'})! 50% रिकवरी बेट: ₹${this.recoveryBase}`);
        }
      }

      // 4. Prepare Prediction for Current Target Period
      if (isNewPeriod) {
        this.lastSettledPeriod = newest.period;
        this._refreshPick();
        if (this.digit8.isHigh) {
          UI.toast(`🔥 HIGH ACCURACY (${this.digit8.matchedText})!`);
        }
        if (this.running && this.pnl >= this.s.target) {
          this.stop(`Target ₹${fmt(this.s.target)} पूरा — ऑटो स्टॉप!`);
        }
      }

      if (LiveSource.targetPeriod && (!this.lastPred || this.lastPred.period !== LiveSource.targetPeriod)) {
        this._refreshPick();
        this.lastPred = { period: LiveSource.targetPeriod, pick: this.currentPick };
      }

      UI.render();
    },

    _gt(a, b) { try { return BigInt(a) > BigInt(b); } catch (e) { return a > b; } },
    _gte(a, b) { try { return BigInt(a) >= BigInt(b); } catch (e) { return a >= b; } },
    _pushOutcome(o) {
      this.outcomes.push(o);
      if (this.outcomes.length > Config.HISTORY_KEEP) this.outcomes.shift();
    },

    toggleRealMode() {
      this.s.realMode = !this.s.realMode;
      Store.save(Config.LS_SETTINGS, this.s);
      UI.toast(this.s.realMode ? 'REAL BET MODE ON' : 'SIM MODE ON (Virtual)');
      UI.render();
    },

    resetSession() {
      this.stop();
      Object.assign(this, {
        pending: null, lastPred: null, level: 0, pnl: 0, wins: 0, losses: 0,
        outcomes: [], lastBanner: null, waitingStreak: false, inRecovery: false,
        lossPool: 0, recoveryBase: 0,
      });
      if (!this.s.realMode) this.balance = Number(this.s.startBalance);
      UI.render();
    },

    applySettings(ns) {
      this.s = ns;
      Store.save(Config.LS_SETTINGS, ns);
      LiveSource.setRoundSec(Number(ns.roundSec));
      if (!ns.realMode && !this.running) this.balance = Number(ns.startBalance);
      if (this.level >= ns.levels) this.level = 0;
      if (ns.strategy !== 'dragon') {
        this.waitingStreak = false;
      }
      this._refreshPick();
      if (LiveSource.targetPeriod) {
        this.lastPred = { period: LiveSource.targetPeriod, pick: this.currentPick };
      }
      UI.render();
    },

    patternStat() {
      const h = this.history.map(r => r.size).join('');
      if (h.length < 4) return null;
      const pat = h.slice(-3);
      let seen = 0, nextB = 0;
      for (let i = 0; i + 3 < h.length; i++) {
        if (h.substr(i, 3) === pat) { seen++; if (h[i + 3] === 'B') nextB++; }
      }
      return { pat, seen, nextB: seen ? (nextB / seen) * 100 : 50 };
    },
  };

  /* ============================= Calc ============================= */
  const Calc = {
    table(base, levels, mult) {
      const rows = []; let total = 0;
      for (let i = 0; i < levels; i++) {
        const stake = base * Math.pow(mult, i);
        total += stake;
        rows.push({ lvl: i + 1, stake, total });
      }
      return { rows, total };
    },
    html(base, levels, mult) {
      const t = Calc.table(base, levels, mult);
      return `
        <table class="as-table">
          <tr><th>LVL</th><th>STAKE ₹</th><th>TOTAL ₹</th></tr>
          ${t.rows.map(r => `<tr><td>${r.lvl}</td><td>${fmt(r.stake)}</td><td>${fmt(r.total)}</td></tr>`).join('')}
        </table>
        <div class="as-warn">
          कुल ${levels} लेवल के लिए आवश्यक पूँजी: <b>₹${fmt(t.total)}</b> (50% रिकवरी बेस: <b>₹${fmt(Math.round(t.total * 0.5))}</b>)
        </div>`;
    },
  };

  /* ============================== UI ============================== */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const fmt = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const keepAwake = on => { try { window.AndroidSuite && window.AndroidSuite.setKeepScreenOn(on); } catch (e) {} };

  const UI = {
    root: null,
    modal: null,
    showAll: false,
    draft: null,

    mount() {
      if (document.getElementById('as-root') || !document.body) return;
      const ui = Store.load(Config.LS_UI, { min: false, hidden: false });
      const pos = Store.load(Config.LS_POS, null);

      const root = document.createElement('div');
      root.id = 'as-root';
      if (ui.min) root.classList.add('as-min');
      if (ui.hidden) root.classList.add('as-hidden');
      if (pos) { root.style.left = pos.x + 'px'; root.style.top = pos.y + 'px'; }
      root.innerHTML = `
        <div class="as-pill" data-drag>B</div>
        <div class="as-card">
          <div class="as-head" data-drag>
            <div class="as-logo">🤖</div>
            <div class="as-title"><b>VIP AUTO BOT</b><small>BY AUTOMATION SUITE</small></div>
            <button class="as-iconbtn" data-act="calc" title="Calculator">🧮</button>
            <span class="as-badge as-badge-sim" id="as-modebadge" data-act="mode" style="cursor:pointer">REAL</span>
            <span class="as-timer" id="as-timer">↻ 00:00</span>
            <button class="as-iconbtn" data-act="min">–</button>
          </div>

          <div class="as-row">
            <div><span class="as-chip-sm" id="as-roundlen">30 SEC</span> <b id="as-period">#----</b></div>
            <div class="as-muted" id="as-lastres">LAST —</div>
          </div>

          <div class="as-signal">
            <div class="as-row" style="margin-top:0">
              <span class="as-muted">SIGNAL</span>
              <span class="as-badge as-badge-sim" id="as-bettype">REAL BET</span>
            </div>
            <div class="as-sig-main" id="as-sig"></div>
            <div class="as-sig-sub" id="as-sigsub"></div>
            <div id="as-acc8" style="margin:6px 0;padding:5px 8px;border-radius:8px;font-size:11px;font-weight:700;text-align:center;"></div>
            <div class="as-bar"><i id="as-roundbar"></i></div>
            <div class="as-last6"><span class="as-muted" style="margin-right:4px">LAST 6</span><span id="as-last6" style="display:flex;gap:4px"></span></div>
            <div class="as-sig-sub" id="as-pattern" style="margin-top:4px"></div>
            <div class="as-banner" id="as-banner">गेम डेटा का इंतज़ार…</div>
          </div>

          <div class="as-grid">
            <div class="as-stat" data-act="refreshbal" style="cursor:pointer"><small>BALANCE ↻</small><b id="as-bal">0</b></div>
            <div class="as-stat"><small>BET</small><b id="as-stake">0</b></div>
            <div class="as-stat"><small>PROFIT</small><b id="as-pnl">0</b></div>
            <div class="as-stat"><small>W/L</small><b id="as-wl">0/0</b></div>
          </div>

          <div class="as-row"><span>TARGET <b id="as-target">₹0</b></span><span class="as-muted" id="as-togo"></span></div>
          <div class="as-progress"><i id="as-progress"></i></div>

          <div class="as-row"><span class="as-muted">W / L / S · LAST 20</span><span class="as-link" data-act="all">VIEW ALL ›</span></div>
          <div class="as-hist" id="as-hist"></div>
          <div id="as-all" style="display:none;max-height:140px;overflow-y:auto"></div>

          <div class="as-controls">
            <button class="as-btn as-btn-start" id="as-startbtn" data-act="toggle">▶ START AUTO</button>
            <button class="as-btn as-btn-once" data-act="once">BET ONCE</button>
            <button class="as-iconbtn" data-act="reset" title="Reset session">↻</button>
            <button class="as-iconbtn" data-act="settings" title="Settings">⚙</button>
          </div>
        </div>`;
      document.body.appendChild(root);
      this.root = root;

      const toast = document.createElement('div');
      toast.id = 'as-toast';
      document.body.appendChild(toast);

      this.mountModal();
      this.bind();
      this.render();
    },

    bind() {
      const r = this.root;
      r.addEventListener('click', e => {
        const a = e.target.closest('[data-act]'); if (!a) return;
        const act = a.dataset.act;
        if (act === 'min') this.setMin(true);
        else if (act === 'mode') Engine.toggleRealMode();
        else if (act === 'refreshbal') {
          const b = LiveSource.scrapeBalance();
          if (b !== null) { Engine.balance = b; UI.toast(`Balance: ₹${fmt(b)}`); UI.render(); }
        }
        else if (act === 'toggle') Engine.running ? Engine.stop('Auto Bot stopped') : Engine.start();
        else if (act === 'once') Engine.betOnce();
        else if (act === 'reset') Engine.resetSession();
        else if (act === 'settings') this.openModal(false);
        else if (act === 'calc') this.openModal(true);
        else if (act === 'all') { this.showAll = !this.showAll; this.render(); }
      });
      this.makeDraggable();
    },

    makeDraggable() {
      const r = this.root;
      let sx, sy, ox, oy, moved = false, active = false, fromPill = false;
      r.addEventListener('pointerdown', e => {
        const h = e.target.closest('[data-drag]');
        if (!h || e.target.closest('button, [data-act="mode"]')) return;
        active = true; moved = false; fromPill = h.classList.contains('as-pill');
        sx = e.clientX; sy = e.clientY;
        const rect = r.getBoundingClientRect(); ox = rect.left; oy = rect.top;
        try { h.setPointerCapture(e.pointerId); } catch (_) {}
      });
      r.addEventListener('pointermove', e => {
        if (!active) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (Math.abs(dx) + Math.abs(dy) > 5) moved = true;
        if (!moved) return;
        const w = r.offsetWidth, hgt = r.offsetHeight;
        const x = Math.min(Math.max(0, ox + dx), window.innerWidth - w);
        const y = Math.min(Math.max(0, oy + dy), window.innerHeight - Math.min(hgt, 60));
        r.style.left = x + 'px'; r.style.top = y + 'px';
      });
      const end = () => {
        if (!active) return;
        active = false;
        if (moved) Store.save(Config.LS_POS, { x: parseInt(r.style.left) || 0, y: parseInt(r.style.top) || 0 });
        else if (fromPill) this.setMin(false);
      };
      r.addEventListener('pointerup', end);
      r.addEventListener('pointercancel', end);
    },

    setMin(min) {
      this.root.classList.toggle('as-min', min);
      const ui = Store.load(Config.LS_UI, {}); ui.min = min; Store.save(Config.LS_UI, ui);
    },

    togglePanel() {
      const hidden = !this.root.classList.contains('as-hidden');
      this.root.classList.toggle('as-hidden', hidden);
      const ui = Store.load(Config.LS_UI, {}); ui.hidden = hidden; Store.save(Config.LS_UI, ui);
    },

    tick(sec, period) {
      if (!this.root) return;
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      $('#as-timer', this.root).textContent = `↻ ${mm}:${ss}`;
      $('#as-period', this.root).textContent = '#' + shortPer(period);
      const rs = Number(Engine.s.roundSec) || 30;
      $('#as-roundbar', this.root).style.width = Math.max(0, Math.min(100, ((rs - sec) / rs) * 100)) + '%';
    },

    render() {
      const r = this.root; if (!r) return;
      const E = Engine, s = E.s;
      const d8 = getDigit8Info(LiveSource.targetPeriod);
      E.digit8 = d8;
      const displayConf = d8.isHigh ? Math.min(95, Math.max(90, E.currentConf)) : E.currentConf;

      const mb = $('#as-modebadge', r);
      mb.textContent = s.realMode ? 'REAL' : 'SIM';
      mb.style.background = s.realMode ? '#e5484d' : '';
      mb.style.color = s.realMode ? '#fff' : '';

      const bt = $('#as-bettype', r);
      if (E.waitingStreak) {
        bt.textContent = '🐉 WAIT STREAK';
        bt.style.background = '#f59e0b';
        bt.style.color = '#111';
      } else if (E.inRecovery) {
        bt.textContent = `♻️ REC ₹${Math.round(E.lossPool)}`;
        bt.style.background = '#9b5de5';
        bt.style.color = '#fff';
      } else if (d8.isHigh) {
        bt.textContent = '🔥 HIGH CONFIRM (8)';
        bt.style.background = '#10b981';
        bt.style.color = '#052e16';
      } else {
        bt.textContent = s.realMode ? 'REAL BET' : 'VIRTUAL ₹';
        bt.style.background = '';
        bt.style.color = '';
      }

      $('#as-roundlen', r).textContent = s.roundSec + ' SEC';
      const last = E.history[E.history.length - 1];
      $('#as-lastres', r).textContent = last ? `LAST #${shortPer(last.period)} ${last.num} ${last.size === 'B' ? 'BIG' : 'SMALL'}` : 'LAST —';

      const pick = E.pending ? E.pending.pick : E.currentPick;
      const big = pick === 'B';
      $('#as-sig', r).innerHTML = `<span class="as-arrow ${big ? 'as-big' : 'as-small'}">${big ? '▲' : '▼'}</span>
        <span class="as-word ${big ? 'as-big' : 'as-small'}">${big ? 'BIG' : 'SMALL'}</span>`;

      const pill = $('.as-pill', r);
      if (pill) {
        pill.textContent = big ? 'B' : 'S';
        pill.style.color = big ? '#e9a13b' : '#38bdf8';
        pill.style.borderColor = d8.isHigh ? '#10b981' : (big ? '#e9a13b' : '#38bdf8');
        pill.style.boxShadow = d8.isHigh ? '0 0 14px rgba(16,185,129,0.85)' : '';
        pill.style.fontSize = '20px';
        pill.style.fontWeight = '900';
      }

      const strat = Strategies[s.strategy] || Strategies.dragon;
      let subText = `${displayConf}% strength · ${strat.name}`;
      if (E.waitingStreak) subText = `🐉 स्ट्रीक का इंतज़ार · Loss ₹${fmt(E.lossPool)} → Next ₹${Math.max(1, Math.round(E.lossPool * 0.5))}`;
      else if (E.inRecovery) subText = `♻️ रिकवरी मोड (Base ₹${E.recoveryBase}) · बाकी ₹${fmt(E.lossPool)}`;
      else if (E.pending) subText += ` · ₹${fmt(E.pending.stake)}`;
      $('#as-sigsub', r).textContent = subText;

      const acc8El = $('#as-acc8', r);
      if (acc8El) {
        if (d8.isHigh) {
          acc8El.style.background = 'rgba(16, 185, 129, 0.18)';
          acc8El.style.border = '1px solid #10b981';
          acc8El.style.color = '#6ee7b7';
          acc8El.textContent = `🔥 HIGH ACCURATE (${d8.matchedText}) · स्ट्रॉन्ग कन्फर्मेशन`;
        } else {
          acc8El.style.background = 'rgba(255, 255, 255, 0.04)';
          acc8El.style.border = '1px solid rgba(255, 255, 255, 0.08)';
          acc8El.style.color = '#94a3b8';
          acc8El.textContent = `Digit Sum → Full: ${d8.fullRoot || '—'} · Last-8: ${d8.last8Root || '—'} · Time: ${d8.timeRoot}`;
        }
      }

      $('#as-last6', r).innerHTML = E.history.slice(-6).map(x => `<span class="as-dotb ${x.size}">${x.size}</span>`).join('');
      const ps = E.patternStat();
      $('#as-pattern', r).textContent = ps ? `seen ${ps.seen}x · next BIG ${ps.nextB.toFixed(1)}%` : 'scanning live history…';

      const b = $('#as-banner', r);
      if (E.lastBanner) { b.textContent = E.lastBanner.text; b.className = 'as-banner ' + (E.lastBanner.win ? 'win' : 'loss'); }

      $('#as-bal', r).textContent = '₹' + fmt(E.balance);
      $('#as-stake', r).textContent = E.waitingStreak ? 'WAIT' : ('₹' + fmt(E.pending ? E.pending.stake : E.stake()));
      const pnl = $('#as-pnl', r);
      pnl.textContent = (E.pnl >= 0 ? '+' : '−') + '₹' + fmt(Math.abs(E.pnl));
      pnl.className = E.pnl > 0 ? 'as-pos' : E.pnl < 0 ? 'as-neg' : '';
      $('#as-wl', r).textContent = `${E.wins}/${E.losses}`;

      $('#as-target', r).textContent = '₹' + fmt(s.target);
      const pct = Math.max(0, Math.min(100, (E.pnl / s.target) * 100));
      $('#as-togo', r).textContent = `${pct.toFixed(0)}% · ₹${fmt(Math.max(0, s.target - E.pnl))} to go · LVL ${E.level + 1}/${s.levels}`;
      $('#as-progress', r).style.width = pct + '%';

      const last20 = E.outcomes.slice(-20);
      $('#as-hist', r).innerHTML = Array.from({ length: 20 }, (_, i) => `<i class="${last20[i] || ''}"></i>`).join('');

      const all = $('#as-all', r);
      all.style.display = this.showAll ? 'block' : 'none';
      if (this.showAll) {
        all.innerHTML = `<table class="as-table"><tr><th>PERIOD</th><th>NUM</th><th>SIZE</th></tr>${
          E.history.slice().reverse().map(x => `<tr><td>#${shortPer(x.period)}</td><td>${x.num}</td><td class="${x.size === 'B' ? 'as-big' : 'as-small'}">${x.size === 'B' ? 'BIG' : 'SMALL'}</td></tr>`).join('')
        }</table>`;
      }
      $('[data-act="all"]', r).textContent = this.showAll ? 'HIDE ‹' : 'VIEW ALL ›';

      const sb = $('#as-startbtn', r);
      sb.textContent = E.running ? '■ STOP AUTO' : '▶ START AUTO';
      sb.className = 'as-btn ' + (E.running ? 'as-btn-stop' : 'as-btn-start');
      r.classList.toggle('as-running', E.running);
    },

    toast(msg) {
      const t = document.getElementById('as-toast'); if (!t) return;
      t.textContent = msg; t.classList.add('show');
      clearTimeout(this._tt); this._tt = setTimeout(() => t.classList.remove('show'), 2500);
    },

    /* ---------------- settings modal ---------------- */
    mountModal() {
      const m = document.createElement('div');
      m.className = 'as-modal'; m.id = 'as-modal';
      m.innerHTML = `
        <div class="as-sheet">
          <div class="as-sheet-head">
            <div style="flex:1"><b>BOT CONFIG & STRATEGY</b><br><small class="as-muted">Trading Bot & Level Automation</small></div>
            <span class="as-badge as-badge-sim">VIP ACTIVE</span>
          </div>
          <div class="as-sheet-body" id="as-mbody"></div>
          <div class="as-sheet-foot">
            <button class="as-btn as-btn-ghost" data-m="cancel">CANCEL</button>
            <button class="as-btn as-btn-gold" data-m="save">SAVE & APPLY</button>
          </div>
        </div>`;
      document.body.appendChild(m);
      this.modal = m;

      m.addEventListener('click', e => {
        if (e.target === m) return this.closeModal();
        const el = e.target.closest('[data-m]'); if (!el) return;
        const d = this.draft, k = el.dataset.m, v = el.dataset.v;
        if (k === 'cancel') return this.closeModal();
        if (k === 'save') { Engine.applySettings(this.readDraft()); this.closeModal(); return this.toast('Settings saved & applied'); }
        if (k === 'strategy') d.strategy = v;
        if (k === 'target') d.target = Number(v);
        if (k === 'stake') d.baseStake = Number(v);
        if (k === 'levels') d.levels = Number(v);
        if (k === 'mult') d.mult = Number(v);
        if (k === 'round') d.roundSec = Number(v);
        if (k === 'realMode') d.realMode = (v === 'true');
        this.renderModal();
      });
      m.addEventListener('input', () => { this.draft = this.readDraft(); this.renderCalc(); });
    },

    openModal(scrollToCalc) {
      this.draft = Object.assign({}, Engine.s);
      this.renderModal();
      this.modal.classList.add('open');
      if (scrollToCalc) setTimeout(() => { const c = document.getElementById('as-calcsec'); c && c.scrollIntoView(); }, 30);
    },
    closeModal() { this.modal.classList.remove('open'); },

    readDraft() {
      const g = id => document.getElementById(id);
      const num = (id, def, min) => { const n = Number(g(id).value); return isFinite(n) && n >= min ? n : def; };
      const d = this.draft;
      return Object.assign({}, d, {
        target: num('as-in-target', d.target, 1),
        baseStake: num('as-in-stake', d.baseStake, 1),
        levels: Math.min(20, Math.floor(num('as-in-levels', d.levels, 1))),
      });
    },

    renderModal() {
      const d = this.draft;
      const chips = (key, vals, label) => vals.map(v => `<button class="as-chip" data-m="${key}" data-v="${v}">${label(v)}</button>`).join('');
      document.getElementById('as-mbody').innerHTML = `
        <div class="as-sec"><h4>1 · AI SIGNAL PREDICTION STRATEGY</h4>
          ${Object.keys(Strategies).map(k => `
            <div class="as-strat ${d.strategy === k ? 'sel' : ''}" data-m="strategy" data-v="${k}">
              <b>${Strategies[k].name}</b><small>${Strategies[k].desc}</small>
            </div>`).join('')}
        </div>

        <div class="as-sec"><h4>2 · TARGET PROFIT ₹ (AUTO-STOP)</h4>
          <input class="as-input" id="as-in-target" type="number" inputmode="decimal" value="${d.target}">
          <div class="as-chips">${chips('target', [200, 500, 1000, 2000, 5000], v => '₹' + v.toLocaleString('en-IN'))}</div>
        </div>

        <div class="as-sec"><h4>3 · LEVEL MAINTENANCE & STAKE</h4>
          <div class="as-two">
            <div><label class="as-label">FIRST BET STAKE (₹)</label><input class="as-input" id="as-in-stake" type="number" inputmode="decimal" value="${d.baseStake}"></div>
            <div><label class="as-label">LEVELS TO MAINTAIN</label><input class="as-input" id="as-in-levels" type="number" inputmode="numeric" value="${d.levels}"></div>
          </div>
          <div class="as-chips">${chips('stake', [1, 2, 6, 10, 20, 50], v => '₹' + v)}</div>
          <div class="as-chips">${chips('levels', [3, 4, 5, 6, 8, 10], v => v + ' LVL')}</div>
          <div class="as-toggle">
            <button class="${d.mult === 2 ? 'on' : ''}" data-m="mult" data-v="2">2X MARTINGALE</button>
            <button class="${d.mult === 3 ? 'on' : ''}" data-m="mult" data-v="3">3X LEVEL TRICK</button>
          </div>
        </div>

        <div class="as-sec" id="as-calcsec"><h4>4 · 2X / 3X LEVEL & BET CALCULATOR</h4>
          <div id="as-calc"></div>
        </div>

        <div class="as-sec"><h4>5 · MODE & ROUND LENGTH</h4>
          <div class="as-toggle" style="margin-bottom:8px">
            <button class="${d.realMode ? 'on' : ''}" data-m="realMode" data-v="true">REAL AUTO-BET</button>
            <button class="${!d.realMode ? 'on' : ''}" data-m="realMode" data-v="false">SIM MODE</button>
          </div>
          <div class="as-toggle">
            ${[30, 60].map(v => `<button class="${d.roundSec === v ? 'on' : ''}" data-m="round" data-v="${v}">${v}s</button>`).join('')}
          </div>
        </div>`;
      this.renderCalc();
    },

    renderCalc() {
      const d = this.draft, el = document.getElementById('as-calc');
      if (el) el.innerHTML = Calc.html(d.baseStake, d.levels, d.mult);
    },
  };

  /* ============================ Boot ============================== */
  function boot() {
    UI.mount();
    Engine.init();
  }

  window.ASOverlay = {
    togglePanel: () => UI.root && UI.togglePanel(),
    start: () => Engine.start(),
    stop: () => Engine.stop(),
    betOnce: () => Engine.betOnce(),
    _remount: () => UI.mount(),
    _modules: { Config, Store, LiveSource, AutoClicker, Strategies, Engine, Calc, UI },
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
