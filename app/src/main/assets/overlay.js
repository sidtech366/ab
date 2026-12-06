/*
 * Automation Suite – Floating Dashboard Overlay
 * --------------------------------------------------------------
 * SANDBOX ONLY: this overlay never reads from or clicks on the host page.
 * All rounds, results and balances are VIRTUAL and generated locally by
 * the SimSource module below. Outcomes are random (crypto RNG), so no
 * "strategy" has an edge – the dashboard shows exactly that.
 *
 * Modules (edit independently):
 *   Config      – constants
 *   Store       – localStorage settings + session persistence
 *   SimSource   – produces rounds (period, countdown, result)
 *   Strategies  – rules that pick B / S from history
 *   Engine      – virtual staking, martingale levels, P/L, stop rules
 *   Calc        – 2X / 3X martingale risk table
 *   UI          – card, modal, drag, minimize, toast
 *
 * Public API: window.ASOverlay.{togglePanel, start, stop, betOnce, setSource}
 */
(function () {
  'use strict';

  // Re-injection guard (SPA route changes / repeated onPageFinished)
  if (window.ASOverlay) {
    if (!document.getElementById('as-root')) window.ASOverlay._remount();
    return;
  }

  /* ============================ Config ============================ */
  const Config = {
    PAYOUT: 0.96,           // net profit on a win = stake × PAYOUT (virtual)
    HISTORY_KEEP: 200,
    LS_SETTINGS: 'as_settings_v1',
    LS_POS: 'as_pos_v1',
    LS_UI: 'as_ui_v1',
  };

  /* ============================ Store ============================= */
  const DEFAULTS = {
    strategy: 'follow',     // follow | alternate | majority | random
    target: 1000,
    baseStake: 10,
    levels: 10,
    mult: 2,                // 2 = 2X martingale, 3 = 3X level
    roundSec: 30,
    startBalance: 10000,
  };

  const Store = {
    load(key, def) {
      try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? def : Object.assign(Array.isArray(def) ? [] : {}, def, v); }
      catch (e) { return def; }
    },
    save(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} },
    settings() { return Store.load(Config.LS_SETTINGS, Object.assign({}, DEFAULTS)); },
  };

  /* ========================== SimSource =========================== */
  // Emits: onTick(secondsLeft, period) and onResult({period, num, size}).
  // Replace via ASOverlay.setSource(obj) with the same shape if your local
  // demo has its own round engine.
  function randomDigit() {
    const a = new Uint32Array(1);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return a[0] % 10;
  }

  const SimSource = {
    period: 1001,
    secondsLeft: 30,
    roundSec: 30,
    _timer: null,
    onTick: () => {},
    onResult: () => {},
    start(roundSec) {
      this.roundSec = roundSec;
      this.secondsLeft = roundSec;
      clearInterval(this._timer);
      this._timer = setInterval(() => this._step(), 1000);
    },
    setRoundSec(s) { this.roundSec = s; if (this.secondsLeft > s) this.secondsLeft = s; },
    _step() {
      this.secondsLeft -= 1;
      if (this.secondsLeft <= 0) {
        const num = randomDigit();
        const res = { period: this.period, num, size: num >= 5 ? 'B' : 'S' };
        this.period += 1;
        this.secondsLeft = this.roundSec;
        this.onResult(res);
      }
      this.onTick(this.secondsLeft, this.period);
    },
  };

  /* ========================== Strategies ========================== */
  // Each rule: (history: [{size:'B'|'S'}] newest-last) => 'B' | 'S'
  const Strategies = {
    follow: {
      name: 'Follow Last (Streak)',
      desc: 'पिछले नतीजे को ही दोहराता है',
      pick: h => (h.length ? h[h.length - 1].size : 'B'),
    },
    alternate: {
      name: 'Alternate (Ping-Pong)',
      desc: 'पिछले नतीजे का उल्टा चुनता है',
      pick: h => (h.length ? (h[h.length - 1].size === 'B' ? 'S' : 'B') : 'S'),
    },
    majority: {
      name: 'Majority of Last 6',
      desc: 'पिछले 6 में जो ज़्यादा आया, वही',
      pick: h => {
        const l = h.slice(-6); const b = l.filter(r => r.size === 'B').length;
        return b >= l.length - b ? 'B' : 'S';
      },
    },
    random: {
      name: 'Coin Flip (Baseline)',
      desc: 'रैंडम चुनाव – तुलना के लिए बेसलाइन',
      pick: () => (randomDigit() >= 5 ? 'B' : 'S'),
    },
  };

  /* ============================ Engine ============================ */
  const Engine = {
    s: Store.settings(),
    source: SimSource,
    history: [],        // results
    outcomes: [],       // 'W' | 'L' | 'S'
    running: false,
    pending: null,      // {period, pick, stake}
    level: 0,
    balance: 0,
    pnl: 0,
    wins: 0,
    losses: 0,
    lastBanner: null,
    currentPick: null,

    init() {
      this.balance = Number(this.s.startBalance);
      this.source.onTick = (sec, period) => { this._maybeBet(period); UI.tick(sec, period); };
      this.source.onResult = res => this._onResult(res);
      this.source.start(Number(this.s.roundSec));
      this.currentPick = this.pick();
    },

    stake() { return Math.round(this.s.baseStake * Math.pow(this.s.mult, this.level) * 100) / 100; },
    pick() { return (Strategies[this.s.strategy] || Strategies.follow).pick(this.history); },

    start() {
      if (this.running) return;
      this.running = true;
      keepAwake(true);
      UI.toast('Simulation started (virtual ₹)');
      UI.render();
    },
    stop(reason) {
      this.running = false;
      keepAwake(false);
      if (reason) UI.toast(reason);
      UI.render();
    },
    betOnce() {
      if (this.pending) return UI.toast('इस राउंड पर पहले से वर्चुअल बेट है');
      this._place(this.source.period);
    },

    _maybeBet(period) {
      if (!this.running || this.pending) return;
      // place on the current round while there is time left
      if (this.source.secondsLeft > 2) this._place(period);
    },

    _place(period) {
      const stake = this.stake();
      if (stake > this.balance) { this.stop('बैलेंस कम – सिमुलेशन रुका'); return; }
      const pick = this.pick();
      this.currentPick = pick;
      this.pending = { period, pick, stake };
      this.balance -= stake;
      UI.toast(`Virtual bet: ₹${fmt(stake)} on ${pick === 'B' ? 'BIG' : 'SMALL'}`);
      UI.render();
    },

    _onResult(res) {
      this.history.push(res);
      if (this.history.length > Config.HISTORY_KEEP) this.history.shift();

      const p = this.pending;
      if (p && p.period === res.period) {
        const win = p.pick === res.size;
        if (win) {
          const profit = p.stake * Config.PAYOUT;
          this.balance += p.stake + profit;
          this.pnl += profit;
          this.wins += 1;
          this.level = 0;
          this.lastBanner = { win: true, text: `#${res.period} → ${res.num} ${res.size === 'B' ? 'BIG' : 'SMALL'}: WIN +₹${fmt(profit)}` };
        } else {
          this.pnl -= p.stake;
          this.losses += 1;
          this.level += 1;
          this.lastBanner = { win: false, text: `#${res.period} → ${res.num} ${res.size === 'B' ? 'BIG' : 'SMALL'}: LOSS −₹${fmt(p.stake)}` };
          if (this.level >= this.s.levels) {
            this.level = 0;
            UI.toast(`${this.s.levels} लेवल पूरे हारे – लेवल रीसेट`);
          }
        }
        this._pushOutcome(win ? 'W' : 'L');
        this.pending = null;
      } else if (p && p.period < res.period) {
        // safety: stale pending (shouldn't happen in sim) – refund & clear
        this.balance += p.stake; this.pending = null;
      } else if (this.running) {
        this._pushOutcome('S');
      }

      this.currentPick = this.pick();

      if (this.running && this.pnl >= this.s.target) this.stop(`Target ₹${fmt(this.s.target)} पूरा – सिमुलेशन रुका`);
      UI.render();
    },

    _pushOutcome(o) { this.outcomes.push(o); if (this.outcomes.length > Config.HISTORY_KEEP) this.outcomes.shift(); },

    resetSession() {
      this.stop();
      Object.assign(this, { pending: null, level: 0, pnl: 0, wins: 0, losses: 0, outcomes: [], lastBanner: null });
      this.balance = Number(this.s.startBalance);
      UI.render();
    },

    applySettings(ns) {
      const balanceChanged = ns.startBalance !== this.s.startBalance;
      this.s = ns;
      Store.save(Config.LS_SETTINGS, ns);
      this.source.setRoundSec(Number(ns.roundSec));
      if (balanceChanged && !this.running) this.balance = Number(ns.startBalance);
      if (this.level >= ns.levels) this.level = 0;
      this.currentPick = this.pick();
      UI.render();
    },

    patternStat() {
      // How often the last-3 pattern appeared in this session's history, and what followed.
      const h = this.history.map(r => r.size).join('');
      if (h.length < 4) return null;
      const pat = h.slice(-3);
      let seen = 0, nextB = 0;
      for (let i = 0; i + 3 < h.length; i++) {
        if (h.substr(i, 3) === pat) { seen++; if (h[i + 3] === 'B') nextB++; }
      }
      return { pat, seen, nextB: seen ? (nextB / seen) * 100 : 0 };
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
      return { rows, total, bustProb: Math.pow(0.5, levels) };
    },
    html(base, levels, mult) {
      const t = Calc.table(base, levels, mult);
      const per100 = 1 - Math.pow(1 - t.bustProb, 100);
      return `
        <table class="as-table">
          <tr><th>LVL</th><th>STAKE ₹</th><th>TOTAL ₹</th></tr>
          ${t.rows.map(r => `<tr><td>${r.lvl}</td><td>${fmt(r.stake)}</td><td>${fmt(r.total)}</td></tr>`).join('')}
        </table>
        <div class="as-warn">
          पूरी लड़ी के लिए पूँजी: <b>₹${fmt(t.total)}</b><br>
          एक सीक्वेंस में सारे ${levels} लेवल हारने की संभावना: <b>${(t.bustProb * 100).toFixed(3)}%</b><br>
          100 सीक्वेंस में कम-से-कम एक बार पूरी पूँजी डूबने की संभावना: <b>${(per100 * 100).toFixed(1)}%</b><br>
          जीतने पर मुनाफ़ा सिर्फ़ ~₹${fmt(base * Config.PAYOUT)} होता है – रैंडम नतीजों पर कोई प्रोग्रेशन बढ़त नहीं देता।
        </div>`;
    },
  };

  /* ============================== UI ============================== */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const fmt = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
        <div class="as-pill" data-drag>AS</div>
        <div class="as-card">
          <div class="as-head" data-drag>
            <div class="as-logo">⚙</div>
            <div class="as-title"><b>AUTOMATION SUITE</b><small>SANDBOX DASHBOARD</small></div>
            <button class="as-iconbtn" data-act="calc" title="Calculator">🧮</button>
            <span class="as-badge as-badge-sim">SIM</span>
            <span class="as-timer" id="as-timer">↻ 00:00</span>
            <button class="as-iconbtn" data-act="min">–</button>
          </div>

          <div class="as-row">
            <div><span class="as-chip-sm" id="as-roundlen">30 SEC</span> <b id="as-period">#0000</b></div>
            <div class="as-muted" id="as-lastres">LAST —</div>
          </div>

          <div class="as-signal">
            <div class="as-row" style="margin-top:0">
              <span class="as-muted">RULE PICK</span>
              <span class="as-badge as-badge-sim">VIRTUAL ₹</span>
            </div>
            <div class="as-sig-main" id="as-sig"></div>
            <div class="as-sig-sub" id="as-sigsub"></div>
            <div class="as-bar"><i id="as-roundbar"></i></div>
            <div class="as-last6"><span class="as-muted" style="margin-right:4px">LAST 6</span><span id="as-last6" style="display:flex;gap:4px"></span></div>
            <div class="as-sig-sub" id="as-pattern" style="margin-top:4px"></div>
            <div class="as-banner" id="as-banner">राउंड का इंतज़ार…</div>
          </div>

          <div class="as-grid">
            <div class="as-stat"><small>BALANCE</small><b id="as-bal">0</b></div>
            <div class="as-stat"><small>STAKE</small><b id="as-stake">0</b></div>
            <div class="as-stat"><small>P/L</small><b id="as-pnl">0</b></div>
            <div class="as-stat"><small>W/L</small><b id="as-wl">0/0</b></div>
          </div>

          <div class="as-row"><span>TARGET <b id="as-target">₹0</b></span><span class="as-muted" id="as-togo"></span></div>
          <div class="as-progress"><i id="as-progress"></i></div>

          <div class="as-row"><span class="as-muted">W / L / S · LAST 20</span><span class="as-link" data-act="all">VIEW ALL ›</span></div>
          <div class="as-hist" id="as-hist"></div>
          <div id="as-all" style="display:none;max-height:140px;overflow-y:auto"></div>

          <div class="as-controls">
            <button class="as-btn as-btn-start" id="as-startbtn" data-act="toggle">▶ START SIM</button>
            <button class="as-btn as-btn-once" data-act="once">BET ONCE</button>
            <button class="as-iconbtn" data-act="reset" title="Reset session">↻</button>
            <button class="as-iconbtn" data-act="settings" title="Settings">⚙</button>
          </div>
          <div class="as-note">सब कुछ वर्चुअल · होस्ट पेज से कोई इंटरैक्शन नहीं · नतीजे रैंडम</div>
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
        else if (act === 'toggle') Engine.running ? Engine.stop('Simulation stopped') : Engine.start();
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
        if (!h || e.target.closest('button')) return;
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
      $('#as-period', this.root).textContent = '#' + period;
      const rs = Number(Engine.s.roundSec);
      $('#as-roundbar', this.root).style.width = ((rs - sec) / rs * 100) + '%';
    },

    render() {
      const r = this.root; if (!r) return;
      const E = Engine, s = E.s;

      $('#as-roundlen', r).textContent = s.roundSec + ' SEC';
      const last = E.history[E.history.length - 1];
      $('#as-lastres', r).textContent = last ? `LAST #${last.period} ${last.num} ${last.size === 'B' ? 'BIG' : 'SMALL'}` : 'LAST —';

      const pick = E.pending ? E.pending.pick : E.currentPick;
      const big = pick === 'B';
      $('#as-sig', r).innerHTML = `<span class="as-arrow ${big ? 'as-big' : 'as-small'}">${big ? '▲' : '▼'}</span>
        <span class="as-word ${big ? 'as-big' : 'as-small'}">${big ? 'BIG' : 'SMALL'}</span>`;
      const strat = Strategies[s.strategy] || Strategies.follow;
      $('#as-sigsub', r).textContent = `${strat.name} · edge 0% (random outcomes)` + (E.pending ? ` · ₹${fmt(E.pending.stake)} placed` : '');

      $('#as-last6', r).innerHTML = E.history.slice(-6).map(x => `<span class="as-dotb ${x.size}">${x.size}</span>`).join('');
      const ps = E.patternStat();
      $('#as-pattern', r).textContent = ps ? `pattern ${ps.pat} seen ${ps.seen}x · next BIG ${ps.nextB.toFixed(1)}% (this session)` : '';

      const b = $('#as-banner', r);
      if (E.lastBanner) { b.textContent = E.lastBanner.text; b.className = 'as-banner ' + (E.lastBanner.win ? 'win' : 'loss'); }

      $('#as-bal', r).textContent = '₹' + fmt(E.balance);
      $('#as-stake', r).textContent = '₹' + fmt(E.pending ? E.pending.stake : E.stake());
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
          E.history.slice().reverse().map(x => `<tr><td>#${x.period}</td><td>${x.num}</td><td class="${x.size === 'B' ? 'as-big' : 'as-small'}">${x.size === 'B' ? 'BIG' : 'SMALL'}</td></tr>`).join('')
        }</table>`;
      }
      $('[data-act="all"]', r).textContent = this.showAll ? 'HIDE ‹' : 'VIEW ALL ›';

      const sb = $('#as-startbtn', r);
      sb.textContent = E.running ? '■ STOP SIM' : '▶ START SIM';
      sb.className = 'as-btn ' + (E.running ? 'as-btn-stop' : 'as-btn-start');
      r.classList.toggle('as-running', E.running);
    },

    toast(msg) {
      const t = document.getElementById('as-toast'); if (!t) return;
      t.textContent = msg; t.classList.add('show');
      clearTimeout(this._tt); this._tt = setTimeout(() => t.classList.remove('show'), 2200);
    },

    /* ---------------- settings modal ---------------- */
    mountModal() {
      const m = document.createElement('div');
      m.className = 'as-modal'; m.id = 'as-modal';
      m.innerHTML = `
        <div class="as-sheet">
          <div class="as-sheet-head">
            <div style="flex:1"><b>CONFIG & STRATEGY</b><br><small class="as-muted">Sandbox simulation settings</small></div>
            <span class="as-badge as-badge-sim">SIM ONLY</span>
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
        if (k === 'save') { Engine.applySettings(this.readDraft()); this.closeModal(); return this.toast('Settings saved'); }
        if (k === 'strategy') d.strategy = v;
        if (k === 'target') d.target = Number(v);
        if (k === 'stake') d.baseStake = Number(v);
        if (k === 'levels') d.levels = Number(v);
        if (k === 'mult') d.mult = Number(v);
        if (k === 'round') d.roundSec = Number(v);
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
        baseStake: num('as-in-stake', d.baseStake, 0.01),
        levels: Math.min(20, Math.floor(num('as-in-levels', d.levels, 1))),
        startBalance: num('as-in-bal', d.startBalance, 1),
      });
    },

    renderModal() {
      const d = this.draft;
      const chips = (key, vals, label) => vals.map(v => `<button class="as-chip" data-m="${key}" data-v="${v}">${label(v)}</button>`).join('');
      document.getElementById('as-mbody').innerHTML = `
        <div class="as-sec"><h4>1 · PICK RULE (no rule beats random results)</h4>
          ${Object.keys(Strategies).map(k => `
            <div class="as-strat ${d.strategy === k ? 'sel' : ''}" data-m="strategy" data-v="${k}">
              <b>${Strategies[k].name}</b><small>${Strategies[k].desc}</small>
            </div>`).join('')}
        </div>

        <div class="as-sec"><h4>2 · TARGET P/L (AUTO-STOP)</h4>
          <input class="as-input" id="as-in-target" type="number" inputmode="decimal" value="${d.target}">
          <div class="as-chips">${chips('target', [200, 500, 1000, 2000, 5000], v => '₹' + v.toLocaleString('en-IN'))}</div>
        </div>

        <div class="as-sec"><h4>3 · STAKE & LEVELS</h4>
          <div class="as-two">
            <div><label class="as-label">FIRST STAKE (₹)</label><input class="as-input" id="as-in-stake" type="number" inputmode="decimal" value="${d.baseStake}"></div>
            <div><label class="as-label">LEVELS</label><input class="as-input" id="as-in-levels" type="number" inputmode="numeric" value="${d.levels}"></div>
          </div>
          <div class="as-chips">${chips('stake', [1, 2, 6, 10, 20, 50], v => '₹' + v)}</div>
          <div class="as-chips">${chips('levels', [5, 6, 7, 8, 10], v => v + ' LVL')}</div>
          <div class="as-toggle">
            <button class="${d.mult === 2 ? 'on' : ''}" data-m="mult" data-v="2">2X MARTINGALE</button>
            <button class="${d.mult === 3 ? 'on' : ''}" data-m="mult" data-v="3">3X LEVEL</button>
          </div>
        </div>

        <div class="as-sec" id="as-calcsec"><h4>4 · 2X / 3X MARTINGALE RISK CALCULATOR</h4>
          <div id="as-calc"></div>
        </div>

        <div class="as-sec"><h4>5 · SIMULATION</h4>
          <label class="as-label">START BALANCE (VIRTUAL ₹)</label>
          <input class="as-input" id="as-in-bal" type="number" inputmode="decimal" value="${d.startBalance}">
          <label class="as-label" style="margin-top:8px">ROUND LENGTH</label>
          <div class="as-toggle">
            ${[5, 10, 30, 60].map(v => `<button class="${d.roundSec === v ? 'on' : ''}" data-m="round" data-v="${v}">${v}s</button>`).join('')}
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
    /** Plug in your own round engine: {start(sec), setRoundSec(sec), period, secondsLeft, onTick, onResult} */
    setSource: src => { clearInterval(Engine.source._timer); Engine.source = src; Engine.init(); },
    _remount: () => UI.mount(),
    _modules: { Config, Store, SimSource, Strategies, Engine, Calc, UI },
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
