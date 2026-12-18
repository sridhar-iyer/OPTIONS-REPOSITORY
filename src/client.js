import { initializeApp } from 'firebase/app';
import { GoogleAuthProvider, getAuth, onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import {
  collection,
  doc,
  getFirestore,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const auth = getAuth(app);

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo: u?.providerData?.map((p) => ({ providerId: p.providerId, email: p.email })) || [],
    },
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let currentUser = null;
let unsubTrades = null;
let unsubPlans = null;
let cachedTrades = [];
let cachedPlans = [];
let lastPlan = null;
let lastVerdict = null;

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = 'none'; }, 4000);
}

function showSignInFallback(reason) {
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') standaloneUrl.hostname = 'localhost';
  const box = document.getElementById('authNoticeBanner');
  if (!box) return;
  box.style.display = 'flex';
  box.innerHTML = `
    <span>${reason}</span>
    <a class="btn sm primary" href="${standaloneUrl.toString()}" target="_blank" rel="noopener noreferrer">Open in Browser to Sign In</a>
  `;
}

async function ensureSignedIn() {
  if (auth.currentUser) return auth.currentUser;
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') {
    standaloneUrl.hostname = 'localhost';
    window.location.replace(standaloneUrl.toString());
    return null;
  }
  try {
    const cred = await signInWithPopup(auth, new GoogleAuthProvider());
    const box = document.getElementById('authNoticeBanner');
    if (box) box.style.display = 'none';
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    if (
      window.self !== window.top ||
      ['auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/unauthorized-domain'].includes(code)
    ) {
      showSignInFallback('Sign-in popup could not complete inside this frame. Open in a full browser tab to sign in with Google.');
    } else {
      toast(`Sign-in error: ${err?.message || code}`);
    }
    return null;
  }
}

function updateAuthUI(user) {
  const pill = document.getElementById('pillAuth');
  const btnIn = document.getElementById('btnSignIn');
  const btnOut = document.getElementById('btnSignOut');
  if (user) {
    pill.textContent = `Signed in: ${user.email || user.displayName || 'Trader'}`;
    pill.className = 'pill ok';
    btnIn.style.display = 'none';
    btnOut.style.display = 'inline-block';
  } else {
    pill.textContent = 'Guest Preview (Sign in to Save)';
    pill.className = 'pill warn';
    btnIn.style.display = 'inline-block';
    btnOut.style.display = 'none';
  }
}

onAuthStateChanged(auth, (user) => {
  currentUser = user;
  updateAuthUI(user);

  if (unsubTrades) { unsubTrades(); unsubTrades = null; }
  if (unsubPlans) { unsubPlans(); unsubPlans = null; }

  if (!user) {
    cachedTrades = [];
    cachedPlans = [];
    renderBlotter();
    refreshScoreboard();
    return;
  }

  const tradesQ = query(collection(db, 'paperTrades'), where('ownerId', '==', user.uid));
  unsubTrades = onSnapshot(
    tradesQ,
    (snap) => {
      cachedTrades = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')));
      renderBlotter();
      refreshScoreboard();
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'paperTrades'); } catch (e) { toast('Permission error loading trades.'); }
    },
  );

  const plansQ = query(collection(db, 'tradePlans'), where('ownerId', '==', user.uid));
  unsubPlans = onSnapshot(
    plansQ,
    (snap) => {
      cachedPlans = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'tradePlans'); } catch (e) { /* logged */ }
    },
  );
});

function updateStrategyVisibility() {
  const strat = document.getElementById('f_strategy').value;
  const isEq = strat === 'long_stock' || strat === 'short_stock';
  const isCC = strat === 'covered_call';
  const isSpread = ['vertical_debit_spread', 'vertical_credit_spread', 'iron_condor'].includes(strat);
  document.querySelectorAll('.eq-field').forEach((el) => {
    el.style.display = (isEq || (isCC && el.classList.contains('cc-field'))) ? 'flex' : 'none';
  });
  document.querySelectorAll('.opt-field').forEach((el) => {
    el.style.display = (!isEq && (!el.classList.contains('spread-field') || isSpread)) ? 'flex' : 'none';
  });
}

function setChip(key, on) {
  const el = document.querySelector(`#factorChips .chip[data-key="${key}"]`);
  if (el) el.classList.toggle('on', Boolean(on));
}

function loadPreset(name) {
  if (name === 'equity_clean') {
    document.getElementById('f_symbol').value = 'AAPL';
    document.getElementById('f_strategy').value = 'long_stock';
    document.getElementById('f_equity').value = '50000';
    document.getElementById('f_risk_pct').value = '0.02';
    document.getElementById('f_entry').value = '195';
    document.getElementById('f_stop').value = '189';
    document.getElementById('f_target').value = '210';
    document.getElementById('f_shares').value = '';
    document.getElementById('f_thesis').value = 'Breakout above 50-day resistance on volume; stop below 189 pivot.';
    setChip('limit_collar_or_settled_cash', true);
    setChip('uncollared_illiquid_market_order', false);
    setChip('margin_pdt_breach_under_25k', false);
  } else if (name === 'call_iv_trap') {
    document.getElementById('f_symbol').value = 'NVDA';
    document.getElementById('f_strategy').value = 'long_call';
    document.getElementById('f_opt_type').value = 'call';
    document.getElementById('f_equity').value = '50000';
    document.getElementById('f_risk_pct').value = '0.02';
    document.getElementById('f_contracts').value = '2';
    document.getElementById('f_strike').value = '140';
    document.getElementById('f_premium').value = '4.50';
    document.getElementById('f_dte').value = '4';
    document.getElementById('f_thesis').value = 'Expecting strong earnings beat tomorrow evening.';
    setChip('defined_risk_spread_or_cap', true);
    setChip('sufficient_dte_exit_buffer', false);
    setChip('pre_event_iv_crush_exposure', true);
    setChip('wide_illiquid_option_spread', false);
    setChip('short_dte_pin_assignment_hazard', false);
  } else if (name === 'credit_spread') {
    document.getElementById('f_symbol').value = 'SPY';
    document.getElementById('f_strategy').value = 'vertical_credit_spread';
    document.getElementById('f_opt_type').value = 'put';
    document.getElementById('f_equity').value = '50000';
    document.getElementById('f_risk_pct').value = '0.02';
    document.getElementById('f_contracts').value = '2';
    document.getElementById('f_strike').value = '580';
    document.getElementById('f_width').value = '5';
    document.getElementById('f_premium').value = '1.50';
    document.getElementById('f_dte').value = '35';
    document.getElementById('f_thesis').value = 'Selling 5-wide OTM put credit spread below weekly support with 35 DTE exit buffer.';
    setChip('defined_risk_spread_or_cap', true);
    setChip('tight_liquid_option_chain', true);
    setChip('sufficient_dte_exit_buffer', true);
    setChip('pre_event_iv_crush_exposure', false);
    setChip('wide_illiquid_option_spread', false);
    setChip('short_dte_pin_assignment_hazard', false);
  } else if (name === 'iron_condor') {
    document.getElementById('f_symbol').value = 'QQQ';
    document.getElementById('f_strategy').value = 'iron_condor';
    document.getElementById('f_opt_type').value = 'put';
    document.getElementById('f_equity').value = '50000';
    document.getElementById('f_risk_pct').value = '0.02';
    document.getElementById('f_contracts').value = '2';
    document.getElementById('f_width').value = '5';
    document.getElementById('f_premium').value = '1.80';
    document.getElementById('f_dte').value = '38';
    document.getElementById('f_thesis').value = 'Range-bound volatility harvest inside 1-SD corridor with planned close at 14 DTE.';
    setChip('defined_risk_spread_or_cap', true);
    setChip('tight_liquid_option_chain', true);
    setChip('sufficient_dte_exit_buffer', true);
    setChip('pre_event_iv_crush_exposure', false);
    setChip('short_dte_pin_assignment_hazard', false);
  } else if (name === 'missing_stop') {
    document.getElementById('f_symbol').value = 'TSLA';
    document.getElementById('f_strategy').value = 'long_stock';
    document.getElementById('f_entry').value = '250';
    document.getElementById('f_stop').value = '';
    document.getElementById('f_target').value = '280';
    document.getElementById('f_thesis').value = 'Momentum feels strong.';
  }
  updateStrategyVisibility();
  evaluateGate();
}

function collectPlanPayload() {
  const factors = {};
  document.querySelectorAll('#factorChips .chip').forEach((c) => {
    factors[c.dataset.key] = c.classList.contains('on');
  });
  return {
    symbol: document.getElementById('f_symbol').value.trim().toUpperCase(),
    strategy: document.getElementById('f_strategy').value,
    option_type: document.getElementById('f_opt_type').value,
    account_equity: document.getElementById('f_equity').value,
    max_risk_pct: document.getElementById('f_risk_pct').value,
    entry_price: document.getElementById('f_entry').value,
    stop_price: document.getElementById('f_stop').value,
    target_price: document.getElementById('f_target').value,
    shares: document.getElementById('f_shares').value,
    contracts: document.getElementById('f_contracts').value,
    strike: document.getElementById('f_strike').value,
    premium: document.getElementById('f_premium').value,
    width: document.getElementById('f_width').value,
    dte: document.getElementById('f_dte').value,
    expiration: document.getElementById('f_exp').value,
    bid: document.getElementById('f_bid').value,
    ask: document.getElementById('f_ask').value,
    thesis: document.getElementById('f_thesis').value,
    factors,
  };
}

async function evaluateGate() {
  const r = await fetch('/api/gate/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(collectPlanPayload()),
  });
  const data = await r.json();
  if (data.error) { toast(data.error); return; }
  lastPlan = data.plan;
  lastVerdict = data.verdict;
  renderVerdict(data.plan, data.verdict);
}

function renderVerdict(plan, v) {
  document.getElementById('verdictProofHash').textContent = `proof:${v.proofHash}`;
  const m = v.computedMetrics || {};
  const metricPairs = [
    ['Planned Risk', m.planned_risk_dollars != null ? `$${m.planned_risk_dollars}` : '—'],
    ['Risk % Equity', m.planned_risk_pct != null ? `${(m.planned_risk_pct * 100).toFixed(2)}%` : '—'],
    ['Reward : Risk', m.reward_to_risk != null ? `${m.reward_to_risk} : 1` : '—'],
    ['Size (Sh/Ctr)', m.planned_shares != null ? `${m.planned_shares} sh` : (m.contracts != null ? `${m.contracts} ctr` : '—')],
    ['Breakeven', m.breakeven != null ? `$${m.breakeven}` : '—'],
    ['Max Profit', m.max_profit_dollars != null ? (typeof m.max_profit_dollars === 'number' ? `$${m.max_profit_dollars}` : m.max_profit_dollars) : '—'],
  ];

  let actionHtml = '';
  if (v.gateStatus === 'ALIGNED') {
    actionHtml = `
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:12px;">
        <button class="btn good" id="btnLogAligned">Log ALIGNED Paper Trade</button>
      </div>`;
  } else {
    actionHtml = `
      <div class="callout bad" style="margin-top:10px;">
        <b>Gate ${v.gateStatus}:</b> ${v.missingFields.length ? `Missing/Invalid: ${v.missingFields.join(', ')} ` : ''}
        ${v.activeDefeaters.length ? `Active Defeaters: ${v.activeDefeaters.join(', ')}` : ''}
      </div>
      <label class="field" style="margin-top:8px;">Explicit Override Reason (required to compare Aligned vs. Overridden ROI)
        <input id="overrideReasonInput" maxlength="500" placeholder="e.g. Deliberately testing override hypothesis on paper..." />
      </label>
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">
        <button class="btn danger" id="btnLogOverride">Override Gate &amp; Log Paper Trade</button>
      </div>`;
  }

  document.getElementById('verdictContainer').innerHTML = `
    <div class="verdict-banner ${v.gateStatus}">
      <div>
        <div class="verdict-title">${v.gateStatus}</div>
        <div class="muted">Kleene K3: <b>${v.kleeneStatus}</b> · ${plan.symbol} (${plan.strategy.replaceAll('_', ' ')})</div>
      </div>
      <span class="badge ${v.gateStatus}">${v.kleeneStatus}</span>
    </div>
    <div class="metrics-grid">
      ${metricPairs.map(([k, val]) => `<div class="metric-box"><div class="k">${k}</div><div class="v">${val}</div></div>`).join('')}
    </div>
    <div class="callout"><b>Steel-Man Counter-Thesis:</b> ${v.steelmanCounter}</div>
    <div class="callout warn"><b>Toulmin Warrant:</b> ${v.toulminWarrant}<br/><b>Rebuttal:</b> ${v.toulminRebuttal}</div>
    ${actionHtml}
  `;

  const btnAligned = document.getElementById('btnLogAligned');
  if (btnAligned) btnAligned.addEventListener('click', () => logPaperTrade(false));
  const btnOverride = document.getElementById('btnLogOverride');
  if (btnOverride) btnOverride.addEventListener('click', () => logPaperTrade(true));
}

async function logPaperTrade(overridden) {
  if (!lastPlan || !lastVerdict) { toast('Run the Pre-Trade Gate first.'); return; }
  const reasonEl = document.getElementById('overrideReasonInput');
  const overrideReason = reasonEl ? reasonEl.value.trim().slice(0, 500) : '';
  if (overridden && !overrideReason) {
    toast('Enter an explicit override reason before logging an overridden trade.');
    return;
  }

  const user = await ensureSignedIn();
  if (!user) return;

  const p = lastPlan;
  const v = lastVerdict;
  const m = v.computedMetrics || {};
  const isCredit = ['vertical_credit_spread', 'covered_call', 'iron_condor'].includes(p.strategy);
  const qty = p.assetType === 'equity'
    ? Number(p.shares || m.planned_shares || m.recommended_max_shares || 1)
    : Number(p.contracts || m.contracts || 1);
  const entryPrice = p.assetType === 'equity' ? Number(p.entryPrice || 0) : Number(p.premium || 0);
  const side = p.assetType === 'equity' ? (p.strategy === 'short_stock' ? 'sell' : 'buy') : (isCredit ? 'sell' : 'buy');
  const plannedRiskDollars = Number(m.planned_risk_dollars || m.max_loss_dollars || m.max_risk_budget_dollars || 100);
  const effectiveGate = overridden ? 'OVERRIDDEN' : v.gateStatus;
  const tradeId = `trd_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

  const planDoc = {
    ownerId: user.uid,
    planId: p.planId,
    symbol: p.symbol,
    strategy: p.strategy,
    assetType: p.assetType,
    accountEquity: Number(p.accountEquity || 0),
    maxRiskPct: Number(p.maxRiskPct || 0.02),
    gateStatus: v.gateStatus,
    kleeneStatus: v.kleeneStatus,
    proofHash: v.proofHash,
    thesis: String(p.thesis || '').slice(0, 1000),
    createdAt: p.createdAt || new Date().toISOString(),
  };

  const tradeDoc = {
    ownerId: user.uid,
    tradeId,
    planId: p.planId,
    symbol: p.symbol,
    occSymbol: v.occSymbol || '',
    assetType: p.assetType,
    strategy: p.strategy,
    side,
    quantity: qty,
    entryPrice,
    exitPrice: null,
    plannedRiskDollars,
    fillSource: 'ledger',
    gateStatus: effectiveGate,
    overridden: Boolean(effectiveGate === 'OVERRIDDEN'),
    overrideReason,
    status: 'OPEN',
    realizedPnl: null,
    rMultiple: null,
    processQuadrant: '',
    mistakeTags: effectiveGate === 'OVERRIDDEN' ? v.activeDefeaters.slice(0, 12) : [],
    openedAt: new Date().toISOString(),
    closedAt: null,
  };

  try {
    await setDoc(doc(db, 'tradePlans', p.planId), planDoc);
    await setDoc(doc(db, 'paperTrades', tradeId), tradeDoc);
    toast(`Logged ${effectiveGate} paper trade on ${p.symbol}.`);
  } catch (err) {
    try { handleFirestoreError(err, OperationType.CREATE, `paperTrades/${tradeId}`); } catch { toast('Failed to save trade.'); }
  }
}

async function importCsv({ sampleName = '', csvText = '' }) {
  const user = await ensureSignedIn();
  if (!user) return;
  const r = await fetch('/api/parse/csv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sampleName, csvText }),
  });
  const data = await r.json();
  if (data.error) { toast(data.error); return; }
  const trades = data.trades || [];
  for (const t of trades) {
    const clean = {
      ownerId: user.uid,
      tradeId: t.tradeId,
      planId: t.planId || '',
      symbol: t.symbol,
      occSymbol: t.occSymbol || '',
      assetType: t.assetType,
      strategy: t.strategy,
      side: t.side,
      quantity: Number(t.quantity || 1),
      entryPrice: Number(t.entryPrice || 0),
      exitPrice: t.exitPrice !== null && t.exitPrice !== undefined ? Number(t.exitPrice) : null,
      plannedRiskDollars: Number(t.plannedRiskDollars || 100),
      fillSource: 'csv',
      gateStatus: 'OVERRIDDEN',
      overridden: true,
      overrideReason: String(t.overrideReason || '').slice(0, 500),
      status: t.status,
      realizedPnl: t.realizedPnl !== null && t.realizedPnl !== undefined ? Number(t.realizedPnl) : null,
      rMultiple: t.rMultiple !== null && t.rMultiple !== undefined ? Number(t.rMultiple) : null,
      processQuadrant: t.processQuadrant || '',
      mistakeTags: (t.mistakeTags || []).slice(0, 12),
      openedAt: t.openedAt || new Date().toISOString(),
      closedAt: t.closedAt || null,
    };
    try {
      await setDoc(doc(db, 'paperTrades', clean.tradeId), clean);
    } catch (err) {
      try { handleFirestoreError(err, OperationType.CREATE, `paperTrades/${clean.tradeId}`); } catch { toast('Error saving imported trade.'); return; }
    }
  }
  toast(`Imported ${trades.length} trade(s) from ${data.broker} CSV.`);
}

async function closeTrade(tradeId) {
  const user = await ensureSignedIn();
  if (!user) return;
  const trade = cachedTrades.find((t) => t.tradeId === tradeId);
  if (!trade) return;
  const raw = window.prompt(`Enter paper exit price for ${trade.symbol} (Entry was $${trade.entryPrice}):`, String(trade.entryPrice));
  if (raw === null || raw.trim() === '') return;
  const exitPrice = Number(raw);
  if (!Number.isFinite(exitPrice) || exitPrice < 0) { toast('Enter a valid non-negative price.'); return; }

  const r = await fetch('/api/autopsy/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      trade,
      exitPrice,
      priorClosedTrades: cachedTrades.filter((t) => t.status === 'CLOSED'),
    }),
  });
  const data = await r.json();
  if (data.error) { toast(data.error); return; }
  const ct = data.closedTrade;
  try {
    await updateDoc(doc(db, 'paperTrades', trade.tradeId), {
      exitPrice: ct.exitPrice,
      realizedPnl: ct.realizedPnl,
      rMultiple: ct.rMultiple,
      status: 'CLOSED',
      processQuadrant: ct.processQuadrant,
      mistakeTags: (ct.mistakeTags || []).slice(0, 12),
      closedAt: ct.closedAt,
    });
    toast(`Closed ${trade.symbol} → ${ct.processQuadrant} ($${ct.realizedPnl})`);
    renderAutopsyDetail(ct, data.autopsy);
  } catch (err) {
    try { handleFirestoreError(err, OperationType.UPDATE, `paperTrades/${trade.tradeId}`); } catch { toast('Failed to close trade.'); }
  }
}

async function inspectAutopsy(tradeId) {
  const trade = cachedTrades.find((t) => t.tradeId === tradeId);
  if (!trade || trade.status !== 'CLOSED') return;
  const r = await fetch('/api/autopsy/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      trade,
      exitPrice: trade.exitPrice,
      priorClosedTrades: cachedTrades.filter((t) => t.status === 'CLOSED'),
    }),
  });
  const data = await r.json();
  if (data.error) { toast(data.error); return; }
  renderAutopsyDetail(data.closedTrade, data.autopsy);
  document.querySelector('nav.tabs button[data-tab="autopsyTab"]').click();
}

function renderAutopsyDetail(trade, a) {
  document.getElementById('autopsyDetailBox').innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
      <b>${trade.symbol} · ${trade.strategy.replaceAll('_', ' ')}</b>
      <span class="badge ${a.processQuadrant}">${a.processQuadrant}</span>
    </div>
    <div class="muted mono" style="margin-bottom:8px;">
      P&amp;L: $${trade.realizedPnl} (${trade.rMultiple}R) · Gate: ${trade.gateStatus} · Discipline: ${a.disciplineVerdict}
    </div>
    <div class="callout">
      <b>Socratic Elenchus Cross-Examination:</b>
      <ul style="margin:6px 0 0 18px; padding:0;">
        ${(a.socraticElenchusQuestions || []).map((q) => `<li>${q}</li>`).join('')}
      </ul>
    </div>
    <div class="callout warn"><b>Toulmin Warrant:</b> ${a.toulminWarrant}<br/><b>Rebuttal:</b> ${a.toulminRebuttal}</div>
    <button class="btn primary sm" id="btnAskDebrief">Run Socratic Debrief</button>
    <div id="neevDebriefOutput" style="margin-top:10px;"></div>
  `;
  document.getElementById('btnAskDebrief').addEventListener('click', () => launchDebrief(trade));
}

async function launchDebrief(trade) {
  const box = document.getElementById('neevDebriefOutput');
  box.innerHTML = '<span class="muted">Compiling Socratic Debrief...</span>';
  const r = await fetch('/api/autopsy/debrief', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trade }),
  });
  const data = await r.json();
  const beats = data.beats || [];
  box.innerHTML = `
    <div class="callout" style="border-left-color:var(--accent);">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
        <b>${data.title || 'Socratic Debrief'}</b>
      </div>
      ${beats.map((b, i) => `
        <div style="margin-top:7px; padding-top:6px; border-top:1px solid rgba(39,53,82,0.5);">
          <span class="mono" style="color:var(--accent); font-size:11px;">[Beat ${i + 1} · ${b.speaker_label}]</span>
          <div style="margin-top:2px;">${b.text}</div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderBlotter() {
  const tbody = document.getElementById('blotterBody');
  if (!currentUser) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted">Sign in with Google to view and save your personal paper trade blotter.</td></tr>';
    return;
  }
  if (!cachedTrades.length) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted">No paper trades logged yet. Evaluate a trade in Tab 1 or import a sample broker CSV above.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedTrades.map((t) => `
    <tr>
      <td class="mono"><b>${t.symbol}</b>${t.occSymbol ? `<div class="muted" style="font-size:10px;">${t.occSymbol}</div>` : ''}</td>
      <td>${String(t.strategy || '').replaceAll('_', ' ')}</td>
      <td class="mono">${t.fillSource}</td>
      <td><span class="badge ${t.gateStatus}">${t.gateStatus}</span></td>
      <td class="mono">${t.quantity}</td>
      <td class="mono">$${t.entryPrice}</td>
      <td class="mono">${t.exitPrice != null ? `$${t.exitPrice}` : '—'}</td>
      <td class="mono" style="color:${Number(t.realizedPnl || 0) >= 0 ? '#86efac' : '#fca5a5'}">${t.realizedPnl != null ? `$${t.realizedPnl}` : 'OPEN'}</td>
      <td class="mono">${t.rMultiple != null ? `${t.rMultiple}R` : '—'}</td>
      <td>${t.processQuadrant ? `<span class="badge ${t.processQuadrant}">${t.processQuadrant}</span>` : '—'}</td>
      <td>
        ${t.status === 'OPEN'
          ? `<button class="btn sm primary" data-close-id="${t.tradeId}">Close</button>`
          : `<button class="btn sm" data-autopsy-id="${t.tradeId}">Autopsy</button>`}
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-close-id]').forEach((b) => b.addEventListener('click', () => closeTrade(b.dataset.closeId)));
  tbody.querySelectorAll('[data-autopsy-id]').forEach((b) => b.addEventListener('click', () => inspectAutopsy(b.dataset.autopsyId)));
}

async function refreshScoreboard() {
  const r = await fetch('/api/scoreboard/compute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trades: cachedTrades }),
  });
  const sb = await r.json();
  const al = sb.alignedBucket || {};
  const ov = sb.overriddenBucket || {};
  document.getElementById('roiScoreboardGrid').innerHTML = `
    <div class="metric-box"><div class="k">ALIGNED Net P&amp;L (${al.count || 0})</div><div class="v" style="color:#86efac;">$${al.netPnl || 0}</div><div class="muted">Win ${al.winRate || 0}% · E[R]=${al.expectancyR || 0}</div></div>
    <div class="metric-box"><div class="k">OVERRIDDEN Net P&amp;L (${ov.count || 0})</div><div class="v" style="color:#fca5a5;">$${ov.netPnl || 0}</div><div class="muted">Win ${ov.winRate || 0}% · E[R]=${ov.expectancyR || 0}</div></div>
    <div class="metric-box"><div class="k">Preventable Loss $</div><div class="v" style="color:#fcd34d;">$${sb.preventableLossDollars || 0}</div><div class="muted">Closed: ${sb.closedCount || 0} · Open: ${sb.openCount || 0}</div></div>
  `;
  const pm = sb.processMatrix || {};
  document.getElementById('matrix2x2').innerHTML = `
    <div class="quad"><div class="num" style="color:#86efac;">${pm.DISCIPLINED_WIN || 0}</div><div class="lbl"><b>DISCIPLINED WIN</b> (Good Process + Profit)</div></div>
    <div class="quad"><div class="num" style="color:#7dd3fc;">${pm.GOOD_PROCESS_LOSS || 0}</div><div class="lbl"><b>GOOD PROCESS LOSS</b> (Valid Stop Honored)</div></div>
    <div class="quad"><div class="num" style="color:#fcd34d;">${pm.LUCKY_BAD_HABIT || 0}</div><div class="lbl"><b>LUCKY BAD HABIT</b> (Rule Breach + Profit)</div></div>
    <div class="quad"><div class="num" style="color:#fca5a5;">${pm.PREVENTABLE_LOSS || 0}</div><div class="lbl"><b>PREVENTABLE LOSS</b> (Overrode Gate + Loss)</div></div>
  `;
  const radar = sb.repeatMistakeRadar || [];
  document.getElementById('repeatRadarBox').innerHTML = radar.length
    ? radar.map((x) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);"><span class="mono">${x.tag}</span><span class="mono">${x.count}× · $${x.netPnl}</span></div>`).join('')
    : '<span class="muted">No recurring mistake patterns logged yet.</span>';
}

// Wire DOM events
document.querySelectorAll('nav.tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'autopsyTab') refreshScoreboard();
  });
});

document.querySelectorAll('#factorChips .chip').forEach((chip) => {
  chip.addEventListener('click', () => chip.classList.toggle('on'));
});
document.getElementById('f_strategy').addEventListener('change', updateStrategyVisibility);
document.getElementById('btnEvaluateGate').addEventListener('click', evaluateGate);
document.getElementById('btnSignIn').addEventListener('click', () => ensureSignedIn());
document.getElementById('btnSignOut').addEventListener('click', () => signOut(auth));

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => loadPreset(btn.dataset.preset));
});
document.querySelectorAll('[data-sample-csv]').forEach((btn) => {
  btn.addEventListener('click', () => importCsv({ sampleName: btn.dataset.sampleCsv }));
});
document.getElementById('btnImportCsv').addEventListener('click', () => {
  importCsv({ csvText: document.getElementById('csvPasteArea').value });
});

fetch('/api/alpaca/status').then((r) => r.json()).then((ap) => {
  const box = document.getElementById('alpacaInfoBox');
  if (box) box.textContent = `Paper endpoint locked (${ap.baseUrl}) · Status: ${ap.configured ? 'Connected' : 'Ready for Paper Keys'}`;
}).catch(() => {});

updateStrategyVisibility();
evaluateGate();
refreshScoreboard();
