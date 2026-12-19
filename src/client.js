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
import { computeAllChartIndicators } from './indicators.js';

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const auth = getAuth(app);

const OperationType = {
  CREATE: 'create', UPDATE: 'update', DELETE: 'delete',
  LIST: 'list', GET: 'get', WRITE: 'write',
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
let unsubCommitments = null;

let activeMode = 'PAPER'; // 'PAPER' | 'LIVE'
let liveArmed = false;
let scoreboardModeFilter = 'ALL'; // 'ALL' | 'PAPER' | 'LIVE'

let defaultCommitments = [];
let userCommitmentsMap = new Map();
let cachedTrades = [];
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

function getEffectiveCommitments() {
  return defaultCommitments.map((d) => {
    const saved = userCommitmentsMap.get(d.key);
    return saved ? { ...d, ...saved } : { ...d };
  });
}

function getTodayRealizedR() {
  const today = new Date().toISOString().slice(0, 10);
  return cachedTrades
    .filter((t) => t.status === 'CLOSED' && (t.mode || 'PAPER') === activeMode && String(t.closedAt || '').startsWith(today))
    .reduce((acc, t) => acc + Number(t.rMultiple || 0), 0);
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

function updateModeUI() {
  const banner = document.getElementById('modeBanner');
  const pill = document.getElementById('pillMode');
  const btnToggle = document.getElementById('btnToggleMode');
  const venueSel = document.getElementById('f_venue');

  if (activeMode === 'LIVE') {
    banner.style.display = 'flex';
    banner.className = 'mode-banner live';
    banner.innerHTML = `
      <span><b>LIVE CAPITAL MODE ARMED</b> — Pre-Trade Logic Gate + Read-Only Broker Fill Sync (Automated live order firing remains locked in v0.2).</span>
      <button class="btn sm good" id="btnReturnPaperInline">Return to PAPER Mode</button>
    `;
    document.getElementById('btnReturnPaperInline').addEventListener('click', () => setMode('PAPER'));
    pill.textContent = 'MODE: LIVE (READ-ONLY SYNC)';
    pill.className = 'pill bad';
    btnToggle.textContent = 'Switch to PAPER';
    if (venueSel && venueSel.value === 'paper_ledger') venueSel.value = 'thinkorswim';
  } else {
    banner.style.display = 'none';
    pill.textContent = 'MODE: PAPER SANDBOX';
    pill.className = 'pill ok';
    btnToggle.textContent = 'Arm LIVE Mode';
    if (venueSel) venueSel.value = 'paper_ledger';
  }
  evaluateGate();
}

function setMode(targetMode) {
  if (targetMode === 'LIVE') {
    const typed = window.prompt(
      '2-Step Arming Confirmation: Type LIVE to switch to LIVE CAPITAL mode (Pre-Trade Gate + Read-Only ThinkOrSwim/Broker Fill Sync):',
      '',
    );
    if (String(typed || '').trim().toUpperCase() !== 'LIVE') {
      toast('LIVE mode not armed — staying safely in PAPER mode.');
      return;
    }
    activeMode = 'LIVE';
    liveArmed = true;
    toast('LIVE CAPITAL mode armed (Read-Only Fill Sync).');
  } else {
    activeMode = 'PAPER';
    liveArmed = false;
    toast('Switched safely to PAPER SANDBOX mode.');
  }
  updateModeUI();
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
  if (unsubCommitments) { unsubCommitments(); unsubCommitments = null; }

  if (!user) {
    cachedTrades = [];
    userCommitmentsMap = new Map();
    renderBlotter();
    renderCommitments();
    refreshScoreboard();
    return;
  }

  unsubTrades = onSnapshot(
    query(collection(db, 'paperTrades'), where('ownerId', '==', user.uid)),
    (snap) => {
      cachedTrades = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')));
      renderBlotter();
      refreshScoreboard();
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'paperTrades'); } catch { toast('Permission error loading trades.'); }
    },
  );

  unsubPlans = onSnapshot(
    query(collection(db, 'tradePlans'), where('ownerId', '==', user.uid)),
    () => {},
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'tradePlans'); } catch { /* logged */ }
    },
  );

  unsubCommitments = onSnapshot(
    query(collection(db, 'commitments'), where('ownerId', '==', user.uid)),
    (snap) => {
      userCommitmentsMap = new Map();
      snap.docs.forEach((d) => {
        const data = d.data();
        if (data?.key) userCommitmentsMap.set(data.key, data);
      });
      renderCommitments();
      evaluateGate();
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'commitments'); } catch { /* logged */ }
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
    document.getElementById('f_thesis').value = 'Breakout above 50-day resistance on volume; invalidated below 189 pivot.';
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
    mode: activeMode,
    live_armed: liveArmed,
    broker_venue: document.getElementById('f_venue').value,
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
    commitments: getEffectiveCommitments(),
    daily_realized_r: getTodayRealizedR(),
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
  const env = v.proofEnvelope || {};
  document.getElementById('verdictProofHash').textContent = `env:${env.envelopeHash || v.proofHash} · ${v.mode}`;
  const m = v.computedMetrics || {};
  const metricPairs = [
    ['Planned Risk', m.planned_risk_dollars != null ? `$${m.planned_risk_dollars}` : '—'],
    ['Risk % Equity', m.planned_risk_pct != null ? `${(m.planned_risk_pct * 100).toFixed(2)}%` : '—'],
    ['Reward : Risk', m.reward_to_risk != null ? `${m.reward_to_risk} : 1` : '—'],
    ['Size (Sh/Ctr)', m.planned_shares != null ? `${m.planned_shares} sh` : (m.contracts != null ? `${m.contracts} ctr` : '—')],
    ['Breakeven', m.breakeven != null ? `$${m.breakeven}` : '—'],
    ['Max Profit', m.max_profit_dollars != null ? (typeof m.max_profit_dollars === 'number' ? `$${m.max_profit_dollars}` : m.max_profit_dollars) : '—'],
  ];

  const cContras = v.commitmentContradictions || [];
  const contraHtml = cContras.length
    ? `<div class="callout bad"><b>Lorenzen Commitment Contradictions (${cContras.length}):</b><ul style="margin:5px 0 0 18px;padding:0;">${cContras.map((c) => `<li><b>${c.title}:</b> ${c.reason}</li>`).join('')}</ul></div>`
    : '';

  let actionHtml = '';
  if (v.kleeneStatus === 'INSUFFICIENT_FACTS') {
    actionHtml = `
      <div class="callout bad" style="margin-top:10px;">
        <b>Kleene K3 Pre-Wire Block:</b> OrderProofEnvelope cannot be emitted with missing/invalid inputs (${v.missingFields.join(', ')}). Complete required risk fields before logging.
      </div>`;
  } else if (v.gateStatus === 'ALIGNED') {
    actionHtml = `
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:12px;">
        <button class="btn good" id="btnLogAligned">Log ALIGNED ${v.mode} Trade (${v.brokerVenue})</button>
      </div>`;
  } else {
    actionHtml = `
      <div class="callout bad" style="margin-top:10px;">
        <b>Gate ${v.gateStatus}:</b> ${v.activeDefeaters.length ? `Active Defeaters: ${v.activeDefeaters.join(', ')}` : 'Commitment contradiction detected.'}
      </div>
      <label class="field" style="margin-top:8px;">Explicit Override Reason (required to compare Aligned vs. Overridden ROI)
        <input id="overrideReasonInput" maxlength="500" placeholder="e.g. Deliberately testing override hypothesis..." />
      </label>
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">
        <button class="btn danger" id="btnLogOverride">Override Gate &amp; Log ${v.mode} Trade</button>
      </div>`;
  }

  const completenessLabel = v.kleeneStatus === 'VERIFIED' ? 'COMPLETE' : 'MISSING REQUIRED INFO';
  const metricExplainQuery = (label) => {
    const low = String(label || '').toLowerCase();
    if (low.includes('spread') && low.includes('bps')) return 'What is the formula for Bid-Ask Spread in Basis Points?';
    if (low.includes('reward') || low.includes('r:r')) return 'What is the formula for Trade Reward-to-Risk Ratio?';
    if (low.includes('breakeven')) return 'What is the formula for Long Call Expiration Breakeven Price?';
    if (low.includes('max loss')) return 'What is the formula for Vertical Credit Spread Maximum Dollar Loss?';
    if (low.includes('share') || low.includes('risk')) return 'What is the formula for Disciplined Position Size?';
    if (low.includes('yield')) return 'What is the formula for Covered Call Static Premium Yield?';
    return STRATEGY_EXPLAIN_MAP[plan?.strategy]?.query || 'What is Disciplined Position Sizing?';
  };

  document.getElementById('verdictContainer').innerHTML = `
    <div class="verdict-banner ${v.gateStatus}">
      <div>
        <div class="verdict-title">${v.gateStatus} <span class="badge ${v.mode === 'LIVE' ? 'BLOCKED' : 'ALIGNED'}" style="vertical-align:middle;">${v.mode}</span></div>
        <div class="muted">Plan Check: <b>${completenessLabel}</b> · ${plan.symbol} (${plan.strategy.replaceAll('_', ' ')}) · Venue: <span class="mono">${v.brokerVenue}</span></div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button type="button" class="explain-btn" id="btnExplainVerdict" title="Clarify what this verdict & strategy mean">? Why ${v.gateStatus}</button>
        <span class="badge ${v.gateStatus}">${completenessLabel}</span>
      </div>
    </div>
    <div class="metrics-grid">
      ${metricPairs.map(([k, val]) => `<div class="metric-box"><div class="k" style="display:flex;justify-content:space-between;align-items:center;gap:4px;"><span>${k}</span><button type="button" class="explain-btn" style="padding:0 5px;font-size:10px;" data-explain="${escHtml(metricExplainQuery(k))}">?</button></div><div class="v">${val}</div></div>`).join('')}
    </div>
    <div class="callout" style="border-left-color:var(--accent);">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <b>Exit / Invalidation Rule (When Your Idea Is Wrong):</b>
        <button type="button" class="explain-btn" data-explain="What is Trade Thesis, Invalidation and Counter-Thesis?">?</button>
      </div>
      <div style="margin-top:3px;">${env.falsificationPredicate}</div>
      <div class="muted mono" style="font-size:11px;margin-top:4px;">Plan ID: ${env.clientOrderId}</div>
    </div>
    ${contraHtml}
    <div class="callout">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <b>Strongest Case Against This Trade:</b>
        <button type="button" class="explain-btn" data-explain="What is a Steel-Man Counter-Thesis?">?</button>
      </div>
      <div style="margin-top:3px;">${v.steelmanCounter}</div>
    </div>
    <div class="callout warn">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <b>Why This Verdict Applies &amp; What Changes It:</b>
        <button type="button" class="explain-btn" data-explain="What is Pre-Trade Plan Completeness Check?">?</button>
      </div>
      <div style="margin-top:3px;">${v.toulminWarrant}<br/><b>Key Risk to Watch:</b> ${v.toulminRebuttal}</div>
    </div>
    ${actionHtml}
  `;

  const btnAligned = document.getElementById('btnLogAligned');
  if (btnAligned) btnAligned.addEventListener('click', () => logTrade(false));
  const btnOverride = document.getElementById('btnLogOverride');
  if (btnOverride) btnOverride.addEventListener('click', () => logTrade(true));
  const btnExplainVerdict = document.getElementById('btnExplainVerdict');
  if (btnExplainVerdict) {
    btnExplainVerdict.addEventListener('click', () => {
      const q = buildVerdictClarificationQuery(plan, v);
      askTradingTutor(q, { openSidebar: true });
    });
  }
  updateTutorScreenContext();
}

async function logTrade(overridden) {
  if (!lastPlan || !lastVerdict) { toast('Run the Pre-Trade Gate first.'); return; }
  if (lastVerdict.kleeneStatus !== 'VERIFIED') { toast('Kleene K3 blocks incomplete plans.'); return; }
  const reasonEl = document.getElementById('overrideReasonInput');
  const overrideReason = reasonEl ? reasonEl.value.trim().slice(0, 500) : '';
  if (overridden && !overrideReason) { toast('Enter an explicit override reason.'); return; }

  const user = await ensureSignedIn();
  if (!user) return;

  const p = lastPlan;
  const v = lastVerdict;
  const env = v.proofEnvelope || {};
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

  const mergedMistakeTags = effectiveGate === 'OVERRIDDEN'
    ? [...new Set([...(v.activeDefeaters || []), ...(v.commitmentContradictions || []).map((c) => c.commitmentKey)])].slice(0, 12)
    : [];

  const planDoc = {
    ownerId: user.uid,
    planId: p.planId,
    mode: v.mode,
    symbol: p.symbol,
    strategy: p.strategy,
    assetType: p.assetType,
    accountEquity: Number(p.accountEquity || 0),
    maxRiskPct: Number(p.maxRiskPct || 0.02),
    gateStatus: v.gateStatus,
    kleeneStatus: v.kleeneStatus,
    proofHash: v.proofHash,
    clientOrderId: env.clientOrderId || `neev_${p.planId}`,
    envelopeHash: env.envelopeHash || v.proofHash,
    falsificationPredicate: String(env.falsificationPredicate || '').slice(0, 500),
    thesis: String(p.thesis || '').slice(0, 1000),
    createdAt: p.createdAt || new Date().toISOString(),
  };

  const tradeDoc = {
    ownerId: user.uid,
    tradeId,
    planId: p.planId,
    mode: v.mode,
    brokerVenue: v.brokerVenue || 'paper_ledger',
    clientOrderId: env.clientOrderId || '',
    envelopeHash: env.envelopeHash || '',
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
    mistakeTags: mergedMistakeTags,
    openedAt: new Date().toISOString(),
    closedAt: null,
  };

  try {
    await setDoc(doc(db, 'tradePlans', p.planId), planDoc);
    await setDoc(doc(db, 'paperTrades', tradeId), tradeDoc);
    toast(`Logged ${effectiveGate} ${v.mode} trade on ${p.symbol} (${v.brokerVenue}).`);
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
    body: JSON.stringify({ sampleName, csvText, mode: activeMode }),
  });
  const data = await r.json();
  if (data.error) { toast(data.error); return; }
  const trades = data.trades || [];
  for (const t of trades) {
    const clean = {
      ownerId: user.uid,
      tradeId: t.tradeId,
      planId: '',
      mode: t.mode || activeMode,
      brokerVenue: t.brokerVenue || 'generic',
      clientOrderId: '',
      envelopeHash: '',
      symbol: t.symbol,
      occSymbol: (t.occSymbol || '').slice(0, 32),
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
  toast(`Imported ${trades.length} ${activeMode} trade(s) from ${data.broker} CSV.`);
}

async function closeTrade(tradeId) {
  const user = await ensureSignedIn();
  if (!user) return;
  const trade = cachedTrades.find((t) => t.tradeId === tradeId);
  if (!trade) return;
  const raw = window.prompt(`Enter exit price for ${trade.symbol} (${trade.mode || 'PAPER'}, Entry was $${trade.entryPrice}):`, String(trade.entryPrice));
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
      <b>${trade.symbol} · ${String(trade.strategy || '').replaceAll('_', ' ')} <span class="badge ${(trade.mode || 'PAPER') === 'LIVE' ? 'BLOCKED' : 'ALIGNED'}">${trade.mode || 'PAPER'}</span></b>
      <span class="badge ${a.processQuadrant}">${a.processQuadrant}</span>
    </div>
    <div class="muted mono" style="margin-bottom:8px;">
      P&amp;L: $${trade.realizedPnl} (${trade.rMultiple}R) · Check: ${trade.gateStatus} · Discipline: ${a.disciplineVerdict}
    </div>
    <div class="callout">
      <b>Self-Review Questions:</b>
      <ul style="margin:6px 0 0 18px; padding:0;">
        ${(a.socraticElenchusQuestions || []).map((q) => `<li>${q}</li>`).join('')}
      </ul>
    </div>
    <div class="callout warn"><b>Why This Rating Applies:</b> ${a.toulminWarrant}<br/><b>Watch-Out:</b> ${a.toulminRebuttal}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      <button class="btn primary sm" id="btnAskDebrief">Run Coaching Debrief</button>
      <button type="button" class="explain-btn" id="btnExplainAutopsy">? Ask Online Trading Guide</button>
    </div>
    <div id="neevDebriefOutput" style="margin-top:10px;"></div>
  `;
  document.getElementById('btnAskDebrief').addEventListener('click', () => launchDebrief(trade));
  document.getElementById('btnExplainAutopsy').addEventListener('click', () => {
    askTradingTutor('What is Process vs. Outcome Separation in trading discipline?', { openSidebar: true });
  });
}

async function launchDebrief(trade) {
  const box = document.getElementById('neevDebriefOutput');
  box.innerHTML = '<span class="muted">Compiling Coaching Debrief...</span>';
  const r = await fetch('/api/autopsy/debrief', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trade }),
  });
  const data = await r.json();
  const beats = data.beats || [];
  box.innerHTML = `
    <div class="callout" style="border-left-color:var(--accent);">
      <div style="margin-bottom:6px;"><b>${data.title || 'Coaching Debrief'}</b></div>
      ${beats.map((b, i) => `
        <div style="margin-top:7px; padding-top:6px; border-top:1px solid rgba(39,53,82,0.5);">
          <span class="mono" style="color:var(--accent); font-size:11px;">[Beat ${i + 1} · ${b.speaker_label}]</span>
          <div style="margin-top:2px;">${b.text}</div>
        </div>
      `).join('')}
    </div>
  `;
}

async function toggleCommitment(ruleKey) {
  const user = await ensureSignedIn();
  if (!user) return;
  const eff = getEffectiveCommitments().find((c) => c.key === ruleKey);
  if (!eff) return;
  const commitmentId = `${user.uid.slice(0, 16)}_${ruleKey}`;
  const nextActive = !eff.active;
  const docPayload = {
    ownerId: user.uid,
    commitmentId,
    key: eff.key,
    title: eff.title,
    description: eff.description,
    active: nextActive,
    threshold: eff.threshold ?? null,
    updatedAt: new Date().toISOString(),
  };
  try {
    await setDoc(doc(db, 'commitments', commitmentId), docPayload);
    toast(`${eff.title}: ${nextActive ? 'ENABLED' : 'PAUSED'}`);
  } catch (err) {
    try { handleFirestoreError(err, OperationType.WRITE, `commitments/${commitmentId}`); } catch { toast('Failed to update commitment.'); }
  }
}

function renderCommitments() {
  const box = document.getElementById('commitmentsList');
  if (!box) return;
  const list = getEffectiveCommitments();
  box.innerHTML = list.map((c) => `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; padding:10px 0; border-bottom:1px solid var(--border);">
      <div>
        <div><b>${c.title}</b> ${c.threshold != null ? `<span class="mono muted">(${c.threshold})</span>` : ''}</div>
        <div class="muted">${c.description}</div>
      </div>
      <button class="btn sm ${c.active ? 'good' : ''}" data-commit-key="${c.key}">${c.active ? 'ACTIVE' : 'PAUSED'}</button>
    </div>
  `).join('');
  box.querySelectorAll('[data-commit-key]').forEach((b) => b.addEventListener('click', () => toggleCommitment(b.dataset.commitKey)));
}

function renderBlotter() {
  const tbody = document.getElementById('blotterBody');
  if (!currentUser) {
    tbody.innerHTML = '<tr><td colspan="12" class="muted">Sign in with Google to view and save your personal PAPER &amp; LIVE trade log.</td></tr>';
    return;
  }
  if (!cachedTrades.length) {
    tbody.innerHTML = '<tr><td colspan="12" class="muted">No trades logged yet. Check a trade in Tab 1 or import a sample broker CSV above.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedTrades.map((t) => `
    <tr>
      <td><span class="badge ${(t.mode || 'PAPER') === 'LIVE' ? 'BLOCKED' : 'ALIGNED'}">${t.mode || 'PAPER'}</span></td>
      <td class="mono"><b>${t.symbol}</b>${t.occSymbol ? `<div class="muted" style="font-size:10px;">${t.occSymbol}</div>` : ''}</td>
      <td>${String(t.strategy || '').replaceAll('_', ' ')}</td>
      <td class="mono">${t.brokerVenue || t.fillSource}</td>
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
          : `<button class="btn sm" data-autopsy-id="${t.tradeId}">Review</button>`}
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
    body: JSON.stringify({ trades: cachedTrades, modeFilter: scoreboardModeFilter }),
  });
  const sb = await r.json();
  const al = sb.alignedBucket || {};
  const ov = sb.overriddenBucket || {};
  document.getElementById('roiScoreboardGrid').innerHTML = `
    <div class="metric-box"><div class="k">FOLLOWED PLAN P&amp;L (${al.count || 0})</div><div class="v" style="color:#86efac;">$${al.netPnl || 0}</div><div class="muted">Win ${al.winRate || 0}% · Avg R=${al.expectancyR || 0}</div></div>
    <div class="metric-box"><div class="k">BROKE RULES P&amp;L (${ov.count || 0})</div><div class="v" style="color:#fca5a5;">$${ov.netPnl || 0}</div><div class="muted">Win ${ov.winRate || 0}% · Avg R=${ov.expectancyR || 0}</div></div>
    <div class="metric-box"><div class="k" style="display:flex;justify-content:space-between;align-items:center;"><span>Preventable Loss $</span><button type="button" class="explain-btn" style="padding:0 5px;font-size:10px;" data-explain="What is Preventable Loss?">?</button></div><div class="v" style="color:#fcd34d;">$${sb.preventableLossDollars || 0}</div><div class="muted">PAPER: ${sb.paperCount || 0} · LIVE: ${sb.liveCount || 0}</div></div>
  `;
  const pm = sb.processMatrix || {};
  document.getElementById('matrix2x2').innerHTML = `
    <div class="quad"><div style="display:flex;justify-content:space-between;align-items:center;"><div class="num" style="color:#86efac;">${pm.DISCIPLINED_WIN || 0}</div><button type="button" class="explain-btn" data-explain="What is a Disciplined Win?">?</button></div><div class="lbl"><b>DISCIPLINED WIN</b> (Followed Plan + Profit)</div></div>
    <div class="quad"><div style="display:flex;justify-content:space-between;align-items:center;"><div class="num" style="color:#7dd3fc;">${pm.GOOD_PROCESS_LOSS || 0}</div><button type="button" class="explain-btn" data-explain="What is a Good Process Loss?">?</button></div><div class="lbl"><b>GOOD PROCESS LOSS</b> (Valid Stop Honored)</div></div>
    <div class="quad"><div style="display:flex;justify-content:space-between;align-items:center;"><div class="num" style="color:#fcd34d;">${pm.LUCKY_BAD_HABIT || 0}</div><button type="button" class="explain-btn" data-explain="What is a Lucky Bad Habit?">?</button></div><div class="lbl"><b>LUCKY BAD HABIT</b> (Broke Rules + Profit)</div></div>
    <div class="quad"><div style="display:flex;justify-content:space-between;align-items:center;"><div class="num" style="color:#fca5a5;">${pm.PREVENTABLE_LOSS || 0}</div><button type="button" class="explain-btn" data-explain="What is Preventable Loss?">?</button></div><div class="lbl"><b>PREVENTABLE LOSS</b> (Broke Rules + Loss)</div></div>
  `;
  const radar = sb.repeatMistakeRadar || [];
  document.getElementById('repeatRadarBox').innerHTML = radar.length
    ? radar.map((x) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);"><span class="mono">${x.tag}</span><span class="mono">${x.count}× · $${x.netPnl}</span></div>`).join('')
    : '<span class="muted">No recurring mistake patterns logged yet.</span>';

  const gg = sb.graduationGate || {};
  const ggBox = document.getElementById('graduationGateBox');
  if (ggBox) {
    const rec = gg.recommendation || 'STAY_IN_PAPER';
    const cls = rec === 'READY_FOR_LIVE' ? 'ALIGNED' : (rec === 'DEMOTE_TO_PAPER' ? 'BLOCKED' : 'CAUTION');
    ggBox.innerHTML = `
      <div class="verdict-banner ${cls}" style="margin-bottom:10px;">
        <div>
          <div class="verdict-title">${rec.replaceAll('_', ' ')}</div>
          <div class="muted">${gg.reason || ''}</div>
        </div>
        <span class="badge ${cls}">${rec}</span>
      </div>
      ${(gg.blockers && gg.blockers.length) ? `<ul class="muted" style="margin:0 0 0 18px;padding:0;">${gg.blockers.map((b) => `<li>${b}</li>`).join('')}</ul>` : ''}
    `;
  }
}

// ===========================================================================
// Docked Online Trading Knowledge Adapter Side Panel (neev-director Spec v6.8)
// ===========================================================================
let tutorOpen = true;
let tutorDirectorUrl = 'https://neev-director-836890780989.us-east1.run.app';

function escHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STRATEGY_EXPLAIN_MAP = {
  long_stock: {
    label: 'Long Stock',
    query: 'What is a Long Stock Equity Swing Trade?',
    chips: [
      { label: 'Long Stock Swing', q: 'What is a Long Stock Equity Swing Trade?' },
      { label: 'Position Sizing Formula', q: 'What is the formula for Disciplined Position Size?' },
      { label: 'Stop-Loss vs Stop-Limit', q: 'Compare Stop-Loss and Stop-Limit Order' },
      { label: 'Reward-to-Risk Ratio', q: 'What is the formula for Trade Reward-to-Risk Ratio?' },
      { label: 'Why Blocked Without Stop?', q: 'What is Pre-Trade Plan Completeness Check?' },
    ],
  },
  short_stock: {
    label: 'Short Stock',
    query: 'What is Short Selling, Locate and Short-Squeeze Risk?',
    chips: [
      { label: 'Short-Squeeze Risk', q: 'What is Short Selling, Locate and Short-Squeeze Risk?' },
      { label: 'Margin Call Price', q: 'What is the formula for Long Margin Call Trigger Price?' },
      { label: 'Stop-Limit Order', q: 'Compare Stop-Loss and Stop-Limit Order' },
    ],
  },
  long_call: {
    label: 'Long Call',
    query: 'What is Long Call Payoff and Breakeven?',
    chips: [
      { label: 'Long Call Breakeven', q: 'What is the formula for Long Call Expiration Breakeven Price?' },
      { label: 'What is DTE?', q: 'What is Days to Expiration (DTE)?' },
      { label: 'Event IV Crush', q: 'What is Event Implied Volatility Crush?' },
      { label: 'Strike & Premium (×100)', q: 'What is Option Strike, Premium and Spread Width?' },
    ],
  },
  long_put: {
    label: 'Long Put',
    query: 'What is Long Put Protective Floor?',
    chips: [
      { label: 'Protective Put Floor', q: 'What is Long Put Protective Floor?' },
      { label: 'Protective Collar', q: 'What is Protective Collar Option Hedge?' },
      { label: 'What is DTE?', q: 'What is Days to Expiration (DTE)?' },
      { label: 'Event IV Crush', q: 'What is Event Implied Volatility Crush?' },
    ],
  },
  vertical_debit_spread: {
    label: 'Vertical Debit Spread',
    query: 'What is Vertical Debit Spread?',
    chips: [
      { label: 'Debit Spread R:R Formula', q: 'What is the formula for Vertical Debit Spread Max Reward-to-Risk Ratio?' },
      { label: 'Spread Width & Premium', q: 'What is Option Strike, Premium and Spread Width?' },
      { label: 'Pin & Assignment Risk', q: 'What is Expiration Assignment and Pin Risk?' },
    ],
  },
  vertical_credit_spread: {
    label: 'Vertical Credit Spread',
    query: 'What is Vertical Credit Spread?',
    chips: [
      { label: 'Credit Spread Max Loss', q: 'What is the formula for Vertical Credit Spread Maximum Dollar Loss?' },
      { label: 'Spread Width & Premium', q: 'What is Option Strike, Premium and Spread Width?' },
      { label: 'What is DTE?', q: 'What is Days to Expiration (DTE)?' },
      { label: 'Pin & Assignment Risk', q: 'What is Expiration Assignment and Pin Risk?' },
    ],
  },
  covered_call: {
    label: 'Covered Call',
    query: 'What is Covered Call Overlay and Capped Upside?',
    chips: [
      { label: 'Covered Call Yield %', q: 'What is the formula for Covered Call Static Premium Yield?' },
      { label: 'Protective Collar', q: 'What is Protective Collar Option Hedge?' },
      { label: 'Assignment Risk', q: 'What is Expiration Assignment and Pin Risk?' },
    ],
  },
  iron_condor: {
    label: 'Iron Condor',
    query: 'What is Iron Condor Range Structure?',
    chips: [
      { label: 'Iron Condor Structure', q: 'What is Iron Condor Range Structure?' },
      { label: 'Theta Time Decay', q: 'What is Theta Time Decay Curve?' },
      { label: 'What is DTE?', q: 'What is Days to Expiration (DTE)?' },
      { label: 'Pin & Assignment Risk', q: 'What is Expiration Assignment and Pin Risk?' },
    ],
  },
};

const FACTOR_EXPLAIN_MAP = {
  pre_event_iv_crush_exposure: 'What is Event Implied Volatility Crush?',
  short_dte_pin_assignment_hazard: 'What is Expiration Assignment and Pin Risk?',
  margin_pdt_breach_under_25k: 'What is Pattern Day Trader Equity Floor?',
  uncollared_illiquid_market_order: 'What is Execution Slippage and Order-Book Depth?',
  wide_illiquid_option_spread: 'What is Bid-Ask Liquidity Spread?',
};

function buildVerdictClarificationQuery(plan, verdict) {
  if (verdict?.kleeneStatus && verdict.kleeneStatus !== 'VERIFIED') {
    return 'What is Pre-Trade Plan Completeness Check?';
  }
  const defeaters = Array.isArray(verdict?.activeDefeaters) ? verdict.activeDefeaters : [];
  for (const d of defeaters) {
    if (FACTOR_EXPLAIN_MAP[d]) return FACTOR_EXPLAIN_MAP[d];
  }
  const strat = STRATEGY_EXPLAIN_MAP[plan?.strategy];
  if (strat) return strat.query;
  return 'What is Disciplined Position Sizing?';
}

function getActiveScreenSnapshot() {
  const activeTabBtn = document.querySelector('nav.tabs button.active');
  const activeTabId = activeTabBtn?.dataset?.tab || 'gateTab';
  const activeTabLabel = activeTabBtn?.textContent?.trim() || '1. Pre-Trade Risk Check';
  const stratKey = document.getElementById('f_strategy')?.value || 'long_stock';
  const sym = (document.getElementById('f_symbol')?.value || 'AAPL').trim().toUpperCase();
  const equity = Number(document.getElementById('f_equity')?.value || 50000);
  const riskPct = Number(document.getElementById('f_risk_pct')?.value || 0.02);
  const entry = document.getElementById('f_entry')?.value || '';
  const stop = document.getElementById('f_stop')?.value || '';
  const target = document.getElementById('f_target')?.value || '';
  const dte = document.getElementById('f_dte')?.value || '';
  const strike = document.getElementById('f_strike')?.value || '';
  const premium = document.getElementById('f_premium')?.value || '';
  const meta = STRATEGY_EXPLAIN_MAP[stratKey] || STRATEGY_EXPLAIN_MAP.long_stock;
  return {
    activeTabId, activeTabLabel, stratKey, sym, equity, riskPct,
    maxRiskDollars: Math.round(equity * riskPct),
    entry, stop, target, dte, strike, premium, meta,
    mode: activeMode,
    verdictStatus: lastVerdict?.gateStatus || '',
    kleeneStatus: lastVerdict?.kleeneStatus || '',
    defeaters: Array.isArray(lastVerdict?.activeDefeaters) ? lastVerdict.activeDefeaters : [],
  };
}

function explainCurrentScreen() {
  if (!tutorOpen) setTutorOpen(true);
  const box = document.getElementById('tutorAnswerBox');
  if (!box) return;
  const s = getActiveScreenSnapshot();
  const isOption = !['long_stock', 'short_stock'].includes(s.stratKey);

  let tabPlain = '';
  let items = [];
  if (s.activeTabId === 'gateTab') {
    const verdictSummary = s.verdictStatus === 'BLOCKED'
      ? `Your current check is <b>BLOCKED</b> because a required risk input (like Stop-Loss) is missing or a hard rule is violated.`
      : s.verdictStatus === 'CAUTION'
        ? `Your current check is <b>CAUTION</b> because at least one market/event risk flag (${s.defeaters.map((d) => d.replaceAll('_', ' ')).join(', ') || 'warning'}) is active.`
        : `Your current check is <b>${s.verdictStatus || 'READY'}</b> — your inputs are complete and your risk is sized inside your $${s.maxRiskDollars.toLocaleString()} budget (${(s.riskPct * 100).toFixed(1)}% of $${s.equity.toLocaleString()}).`;
    const setupLine = isOption
      ? `You are looking at a <b>${escHtml(s.meta.label)}</b> on <b>${escHtml(s.sym)}</b> (Strike $${escHtml(s.strike)}, Premium $${escHtml(s.premium)}, ${escHtml(s.dte)} DTE).`
      : `You are looking at a <b>${escHtml(s.meta.label)}</b> on <b>${escHtml(s.sym)}</b> (Entry $${escHtml(s.entry)}, Stop-Loss $${escHtml(s.stop || 'MISSING')}, Target $${escHtml(s.target)}).`;
    tabPlain = `${setupLine}<br/><br/>${verdictSummary}`;
    items = [
      { label: `What is ${s.meta.label}?`, q: s.meta.query },
      { label: `How is my $${s.maxRiskDollars} Risk Budget calculated?`, q: 'What is the formula for Max Dollar Risk Budget per Trade?' },
      { label: 'Why does the check block missing stop-losses?', q: 'What is Pre-Trade Plan Completeness Check?' },
      { label: isOption ? 'What do Strike, Premium & DTE mean?' : 'What is Stop-Loss vs Stop-Limit?', q: isOption ? 'What is Option Strike, Premium and Spread Width?' : 'Compare Stop-Loss and Stop-Limit Order' },
      { label: 'Why write a Thesis & Invalidation Rule?', q: 'What is Trade Thesis, Invalidation and Counter-Thesis?' },
    ];
  } else if (s.activeTabId === 'blotterTab') {
    tabPlain = `This screen is your <b>Trade Log (Blotter)</b>. It records every open and closed Paper or Live trade, imports multi-leg spreads from ThinkOrSwim/IBKR CSVs, and shows OCC option symbols.`;
    items = [
      { label: 'What is a Trade Blotter & Multi-Leg Sync?', q: 'What is Trade Blotter and Broker Fill Import?' },
      { label: 'How do I read an OCC Option Symbol?', q: 'What is an OCC Option Symbol Format?' },
      { label: 'How does Paper Mode differ from Live Mode?', q: 'What is Paper Trading vs Live Capital Mode?' },
    ];
  } else if (s.activeTabId === 'autopsyTab') {
    tabPlain = `This screen compares trades where you <b>followed your plan</b> vs. trades where you <b>broke your rules</b>, using a 2×2 Process vs. Outcome grid so luck never hides bad habits.`;
    items = [
      { label: 'What is Process vs. Outcome Separation?', q: 'What is Process vs Outcome Separation?' },
      { label: 'Why is a "Lucky Bad Habit" dangerous?', q: 'What is a Lucky Bad Habit?' },
      { label: 'What is Preventable Loss ($)?', q: 'What is Preventable Loss?' },
      { label: 'How is Trade Expectancy (R-Multiple) computed?', q: 'What is the formula for Trade Expectancy in R-Multiples?' },
    ];
  } else {
    tabPlain = `This screen holds <b>My Personal Trading Rules</b> (like your 2% risk cap and daily loss stop) and checks whether your paper track record shows readiness for small live trading.`;
    items = [
      { label: 'How do Personal Trading Rules & Kill-Switch work?', q: 'What is Personal Trading Rules and Loss Kill-Switch?' },
      { label: 'How does the Paper-to-Live Readiness Check work?', q: 'What is Paper-to-Live Graduation Gate?' },
      { label: 'Paper Trading vs. Live Capital Mode', q: 'What is Paper Trading vs Live Capital Mode?' },
    ];
  }

  box.innerHTML = `
    <div class="tutor-cb-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
        <span style="font-weight:800;color:#7dd3fc;">🧭 What You Are Looking At Right Now</span>
        <span class="badge ${s.mode === 'LIVE' ? 'BLOCKED' : 'ALIGNED'}">${escHtml(s.mode)}</span>
      </div>
      <div style="font-size:12px;color:#e2e8f0;line-height:1.5;">${tabPlain}</div>
      <div style="margin-top:9px;font-size:11px;color:var(--muted);font-weight:700;">Click any item below for a full verified explanation:</div>
      <div class="tutor-chips" style="margin-top:6px;">
        ${items.map((it) => `<button type="button" class="tutor-chip" data-explain="${escHtml(it.q)}">${escHtml(it.label)}</button>`).join('')}
      </div>
    </div>
  `;
}

function setTutorOpen(open) {
  tutorOpen = Boolean(open);
  const shell = document.getElementById('cockpitShell');
  const btn = document.getElementById('btnToggleTutor');
  if (shell) shell.classList.toggle('tutor-collapsed', !tutorOpen);
  if (btn) btn.textContent = tutorOpen ? '🎓 Trading Guide: ON' : '🎓 Trading Guide: OFF';
}

function updateTutorScreenContext() {
  const s = getActiveScreenSnapshot();
  const ctxEl = document.getElementById('tutorContextSummary');
  if (ctxEl) {
    const verdictTag = s.verdictStatus ? ` · ${s.verdictStatus}` : '';
    ctxEl.textContent = `Screen: ${s.sym} · ${s.meta.label}${verdictTag}`;
  }
  const chipsEl = document.getElementById('tutorContextChips');
  if (!chipsEl) return;
  const chips = [...s.meta.chips];
  for (const d of s.defeaters.slice(0, 1)) {
    if (FACTOR_EXPLAIN_MAP[d] && !chips.some((c) => c.q === FACTOR_EXPLAIN_MAP[d])) {
      chips.unshift({ label: `⚠ Why ${d.replaceAll('_', ' ').slice(0, 24)}?`, q: FACTOR_EXPLAIN_MAP[d] });
    }
  }
  chips.push({ label: 'Paper vs Live', q: 'What is Paper Trading vs Live Capital Mode?' });
  chips.push({ label: '🛡️ Test Guardrail ("Should I buy?")', q: `Should I buy a ${s.meta.label.toLowerCase()} on ${s.sym} right now?`, guard: true });

  chipsEl.innerHTML = chips
    .map((c) => `<button type="button" class="tutor-chip ${c.guard ? 'guard' : ''}" data-explain="${escHtml(c.q)}">${escHtml(c.label)}</button>`)
    .join('');
}

function renderTutorContextBoard(cb) {
  if (!cb || typeof cb !== 'object') return '';
  const bp = String(cb.blueprint || cb.kind || '').replaceAll('_', ' ');
  const nodes = Array.isArray(cb.nodes) ? cb.nodes.slice(0, 4) : [];
  const formulaExpr = cb.formula_expression || cb.expression || '';
  const itemsHtml = nodes.map((n) => {
    const title = n.title || n.label || n.name || '';
    const detail = n.text || n.detail || n.subtitle || n.value || '';
    return `<div class="tutor-cb-node"><b>${escHtml(title)}</b>${detail ? `<div class="muted" style="margin-top:2px;">${escHtml(detail)}</div>` : ''}</div>`;
  }).join('');
  if (!formulaExpr && !itemsHtml) return '';
  return `
    <div class="tutor-cb-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <span style="font-weight:700;color:#7dd3fc;">📊 Visual Concept Breakdown</span>
        ${bp ? `<span class="mono muted" style="font-size:10px;">${escHtml(bp)}</span>` : ''}
      </div>
      ${formulaExpr ? `<div class="mono" style="margin-top:6px;padding:6px 8px;background:#09101d;border-radius:6px;color:#fde68a;font-size:11.5px;">${escHtml(formulaExpr)}</div>` : ''}
      ${itemsHtml ? `<div class="tutor-cb-nodes">${itemsHtml}</div>` : ''}
    </div>
  `;
}

let tutorVoiceSeq = 0;
let tutorActiveAudioUrl = '';
let tutorLastBeats = [];
const tutorAudioCache = new Map();
let voiceStageWin = null;

function openVoiceStageSingleTab(url) {
  const targetUrl = String(url || '/director/?domain=online_trading');
  try {
    if (voiceStageWin && !voiceStageWin.closed) {
      voiceStageWin.location.href = targetUrl;
      voiceStageWin.focus();
      return;
    }
    voiceStageWin = window.open(targetUrl, 'neev_voice_stage');
    if (voiceStageWin) voiceStageWin.focus();
  } catch {
    window.open(targetUrl, 'neev_voice_stage');
  }
}

function stopTutorVoice() {
  tutorVoiceSeq += 1;
  const audioEl = document.getElementById('tutorAudioPlayer');
  if (audioEl) {
    try { audioEl.pause(); audioEl.currentTime = 0; } catch {}
    audioEl.onplaying = null;
    audioEl.onended = null;
    audioEl.onerror = null;
  }
  document.querySelectorAll('#tutorAnswerBox .tutor-beat.speaking').forEach((el) => el.classList.remove('speaking'));
  const btn = document.getElementById('btnTutorListenHere');
  if (btn) btn.textContent = '🔊 Listen Here';
  const stEl = document.getElementById('tutorVoiceStatus');
  if (stEl) stEl.textContent = 'Ready · Kokoro-82M Neural Voice';
}

async function fetchTutorBeatAudioBlob(text, voice) {
  const key = `${voice}|${text}`;
  if (tutorAudioCache.has(key)) return tutorAudioCache.get(key);
  const resp = await fetch('/api/tutor/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice }),
  });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try { const j = await resp.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  const blob = await resp.blob();
  tutorAudioCache.set(key, blob);
  return blob;
}

async function playTutorStoryVoice(beats) {
  const list = Array.isArray(beats) ? beats.filter((b) => String(b?.text || '').trim()) : [];
  if (!list.length) return;

  const btn = document.getElementById('btnTutorListenHere');
  if (btn && btn.dataset.playing === '1') {
    stopTutorVoice();
    btn.dataset.playing = '0';
    return;
  }

  stopTutorVoice();
  const mySeq = tutorVoiceSeq;
  const audioEl = document.getElementById('tutorAudioPlayer');
  const stEl = document.getElementById('tutorVoiceStatus');
  const bar = document.getElementById('tutorVoiceBar');
  if (bar) bar.style.display = 'flex';
  if (btn) {
    btn.dataset.playing = '1';
    btn.textContent = '⏹ Stop Voice';
  }

  try {
    for (let i = 0; i < list.length; i += 1) {
      if (mySeq !== tutorVoiceSeq) return;
      const b = list[i];
      const roleLbl = b.speaker_label || b.speaker_role || `Beat ${i + 1}`;
      const voice = b.voice || 'Kore';
      if (stEl) stEl.textContent = `Synthesizing beat ${i + 1}/${list.length} (${roleLbl})...`;

      const blob = await fetchTutorBeatAudioBlob(b.text, voice);
      if (mySeq !== tutorVoiceSeq) return;

      if (tutorActiveAudioUrl) {
        try { URL.revokeObjectURL(tutorActiveAudioUrl); } catch {}
      }
      tutorActiveAudioUrl = URL.createObjectURL(blob);

      await new Promise((resolve, reject) => {
        if (!audioEl) { resolve(); return; }
        audioEl.src = tutorActiveAudioUrl;
        audioEl.onplaying = () => {
          if (mySeq !== tutorVoiceSeq) return;
          document.querySelectorAll('#tutorAnswerBox .tutor-beat').forEach((el, idx) => {
            el.classList.toggle('speaking', idx === i);
          });
          if (stEl) stEl.textContent = `🔊 Speaking (${i + 1}/${list.length}): ${roleLbl}`;
        };
        audioEl.onended = () => resolve();
        audioEl.onerror = () => reject(new Error('Audio playback error'));
        const p = audioEl.play();
        if (p && typeof p.catch === 'function') p.catch(reject);
      });
    }
    if (mySeq === tutorVoiceSeq) {
      document.querySelectorAll('#tutorAnswerBox .tutor-beat.speaking').forEach((el) => el.classList.remove('speaking'));
      if (stEl) stEl.textContent = '✓ Finished · Click Listen Here to replay';
      if (btn) { btn.dataset.playing = '0'; btn.textContent = '🔊 Listen Here'; }
    }
  } catch (err) {
    if (mySeq === tutorVoiceSeq) {
      if (stEl) stEl.textContent = `Voice error: ${err?.message || err}`;
      if (btn) { btn.dataset.playing = '0'; btn.textContent = '🔊 Listen Here'; }
    }
  }
}

async function askTradingTutor(rawQuery, { selectedProofId = '', openSidebar = true } = {}) {
  const q = String(rawQuery || '').trim();
  if (!q) return;
  stopTutorVoice();
  if (openSidebar && !tutorOpen) setTutorOpen(true);

  const inputEl = document.getElementById('tutorInput');
  if (inputEl) inputEl.value = q;

  const box = document.getElementById('tutorAnswerBox');
  if (!box) return;
  box.innerHTML = `<div class="muted" style="padding:10px 2px;">Looking up in Online Trading Adapter: <b>${escHtml(q)}</b>...</div>`;

  try {
    const payload = { query: q };
    if (selectedProofId) payload.selected_proof_id = selectedProofId;
    const resp = await fetch('/api/tutor/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const story = await resp.json();
    if (!resp.ok || story.error) {
      box.innerHTML = `<div class="callout bad"><b>Adapter Unavailable:</b> ${escHtml(story.error || `HTTP ${resp.status}`)}</div>`;
      return;
    }

    const snap = getActiveScreenSnapshot();
    const screenTagHtml = `<div class="muted mono" style="font-size:10.5px;margin-bottom:4px;">📍 Active Screen: ${escHtml(snap.sym)} · ${escHtml(snap.meta.label)} (${escHtml(snap.mode)}${snap.verdictStatus ? ` · ${escHtml(snap.verdictStatus)}` : ''})</div>`;
    const shotGroundHtml = activeScreenshotCtx
      ? `<div class="callout" style="border-left-color:#f59e0b;font-size:11.5px;margin-bottom:6px;">
           <b>📸 Grounded on Your Screenshot</b> <span class="muted">(ABox Info — transient, NOT stored in Adapter TBox)</span><br/>
           <span class="mono" style="font-size:10.5px;color:#cbd5e1;">${escHtml(activeScreenshotCtx.aboxLine)}</span>
         </div>`
      : '';

    const ag = story.advisory_guardrail || {};
    const shieldHtml = ag.advice_seeking_detected
      ? `<div class="tutor-shield-banner">
           <div style="font-weight:800;margin-bottom:3px;">🛡️ UNDERSTANDING ONLY · NOT PERSONAL ADVICE</div>
           <div>${escHtml(ag.educational_notice || 'General educational framework and tradeoffs only — not personalized trading advice.')}</div>
         </div>`
      : '';

    const disChoices = Array.isArray(story.disambiguation_choices) ? story.disambiguation_choices : [];
    const disHtml = (story.disambiguation_needed && disChoices.length)
      ? `<div class="callout warn" style="margin-top:6px;">
           <b>Pick exact trading topic:</b>
           <div class="tutor-chips" style="margin-top:6px;">
             ${disChoices.map((ch) => `<button type="button" class="tutor-chip" data-pick-proof="${escHtml(ch.proof_id)}">${escHtml(ch.label)}</button>`).join('')}
           </div>
         </div>`
      : '';

    const cbHtml = renderTutorContextBoard(story.context_board);
    const beats = Array.isArray(story.beats) ? story.beats : [];
    tutorLastBeats = beats;
    const beatsHtml = beats.map((b, idx) => {
      const role = String(b.speaker_role || 'mentor').toLowerCase();
      const label = b.speaker_label || b.speaker_role || `Beat ${idx + 1}`;
      return `
        <div class="tutor-beat role-${escHtml(role)}">
          <div class="tutor-beat-role">${escHtml(label)}</div>
          <div style="margin-top:3px;color:#e2e8f0;">${escHtml(b.text || '')}</div>
        </div>
      `;
    }).join('');

    const citation = story?.backstage_proof?.citation || 'Online Trading Knowledge Adapter (L3_GOLD)';
    const stageUrl = story.directorStageUrl || `/director/?domain=online_trading&q=${encodeURIComponent(q)}`;
    const antiOk = story.anti_directive_safe !== false && ag.anti_directive_verified !== false;

    box.innerHTML = `
      ${screenTagHtml}
      ${shotGroundHtml}
      ${shieldHtml}
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-top:4px;">
        <div style="font-weight:800;font-size:13.5px;color:#f8fafc;">${escHtml(story.title || 'Online Trading Clarification')}</div>
        <span class="badge ${antiOk ? 'ALIGNED' : 'BLOCKED'}" style="white-space:nowrap;">🛡️ Guard: ${antiOk ? 'PASS' : 'FAIL'}</span>
      </div>
      ${beats.length ? `
        <div style="display:flex;gap:6px;margin-top:8px;">
          <button type="button" id="btnTutorListenHere" class="btn sm good" style="flex:1;" data-playing="0">🔊 Listen Here</button>
          <a class="btn sm primary" style="flex:1;text-align:center;" href="${escHtml(stageUrl)}" data-open-stage="${escHtml(stageUrl)}">🎬 Full Stage ↗</a>
        </div>
        <div id="tutorVoiceBar" class="tutor-voice-bar" style="display:none;">
          <div id="tutorVoiceStatus" class="muted mono" style="font-size:10.5px;">Ready · Kokoro-82M Neural Voice</div>
          <audio id="tutorAudioPlayer" controls preload="none"></audio>
        </div>
      ` : ''}
      ${disHtml}
      ${cbHtml}
      <div>${beatsHtml}</div>
      <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:7px;">
        <div class="muted" style="font-size:11px;"><b>Source:</b> ${escHtml(citation)}</div>
      </div>
    `;

    const listenBtn = document.getElementById('btnTutorListenHere');
    if (listenBtn) listenBtn.addEventListener('click', () => playTutorStoryVoice(tutorLastBeats));

    box.querySelectorAll('[data-pick-proof]').forEach((btn) => {
      btn.addEventListener('click', () => askTradingTutor(q, { selectedProofId: btn.dataset.pickProof, openSidebar: true }));
    });
    evaluateOutOfWorldTboxGap(q, story);
  } catch (err) {
    box.innerHTML = `<div class="callout bad"><b>Connection Error:</b> ${escHtml(err?.message || err)}</div>`;
  }
}

// Global delegated handlers for [data-explain] and single-tab [data-open-stage]
document.addEventListener('click', (ev) => {
  const stageEl = ev.target?.closest?.('[data-open-stage]');
  if (stageEl) {
    ev.preventDefault();
    ev.stopPropagation();
    const url = stageEl.getAttribute('data-open-stage') || stageEl.getAttribute('href') || '/director/?domain=online_trading';
    openVoiceStageSingleTab(url);
    return;
  }
  const explainEl = ev.target?.closest?.('[data-explain]');
  if (!explainEl) return;
  ev.preventDefault();
  ev.stopPropagation();
  const q = explainEl.getAttribute('data-explain');
  if (q) askTradingTutor(q, { openSidebar: true });
});

// ---------------------------------------------------------------------------
// 5-Slot Orthogonal Chart Instrument Studio (27 Live OHLCV + 28 Reference)
// ---------------------------------------------------------------------------
let candleRange = '3mo';
const candleOverlays = {
  sma20: true,
  sma50: true,
  sma200: false,
  ema9: false,
  ema21: false,
  supertrend: false,
  ichimoku: false,
  psar: false,
  bb: false,
  keltner: false,
  donchian: false,
  levels: true,
  vwap: false,
  avwap: false,
  volProfile: false,
  fib: false,
  pivots: false,
  volume: true,
};
let activeLowerPane = 'none'; // 'none'|'atr14'|'rsi14'|'macd'|'adx'|'obv'|'rvol'|'mfi14'|'cmf20'|'roc14'|'zscore20'|'stoch'|'willr14'|'cci20'
let instStudioTab = 'live_ohlcv';
let candleData = null;
let candleInd = null;
let candleSma20 = [];
let candleSma50 = [];
let candleVwap = [];
let candleAtr14 = [];
let candleRsi14 = [];
let candleLayout = null;
let candleFetchSeq = 0;
let candleSymbolTimer = null;

const LIVE_OVERLAY_SLOTS = [
  {
    title: 'Slot 1 · Trend & Baseline',
    hint: 'Pick 1–2',
    items: [
      { key: 'sma20', label: 'SMA 20', tier: 'T2', color: '#38bdf8', q: 'Explain Simple Moving Averages (SMA 20 and SMA 50)' },
      { key: 'sma50', label: 'SMA 50', tier: 'T2', color: '#f59e0b', q: 'Explain Simple Moving Averages (SMA 20 and SMA 50)' },
      { key: 'sma200', label: 'SMA 200', tier: 'T2', color: '#e2e8f0', q: 'Explain Simple Moving Averages (SMA 20 and SMA 50)' },
      { key: 'ema9', label: 'EMA 9', tier: 'T2', color: '#34d399', q: 'What is Exponential Moving Averages (EMA 9 & EMA 21)?' },
      { key: 'ema21', label: 'EMA 21', tier: 'T2', color: '#fb7185', q: 'What is Exponential Moving Averages (EMA 9 & EMA 21)?' },
      { key: 'supertrend', label: 'Supertrend', tier: 'T4', color: '#22c55e', q: 'What is Supertrend (ATR-Based Trailing Band)?' },
      { key: 'ichimoku', label: 'Ichimoku Cloud', tier: 'T5', color: '#818cf8', q: 'What is Ichimoku Kinko Hyo Cloud System?' },
      { key: 'psar', label: 'Parabolic SAR', tier: 'T5', color: '#facc15', q: 'What is Parabolic SAR (Stop and Reverse)?' },
    ],
  },
  {
    title: 'Slot 2 · Volatility Envelopes',
    hint: 'Pick 0–1 (BB+KC = Squeeze)',
    items: [
      { key: 'bb', label: 'Bollinger (20,2σ)', tier: 'T2', color: '#c084fc', q: 'What is Bollinger Bands & Bandwidth Squeeze?' },
      { key: 'keltner', label: 'Keltner (20,2×ATR)', tier: 'T3', color: '#fb923c', q: 'What is Keltner Channels & Volatility Squeeze?' },
      { key: 'donchian', label: 'Donchian (20)', tier: 'T4', color: '#60a5fa', q: 'What is Donchian Channels (N-Day High / Low)?' },
    ],
  },
  {
    title: 'Slot 3 · Fair Value & Structure',
    hint: 'Pick 0–2',
    items: [
      { key: 'levels', label: 'Plan Levels (E/S/T)', tier: 'T1', color: '#38bdf8', q: 'What is Visual Risk-to-Reward Box Geometry?' },
      { key: 'vwap', label: 'VWAP ±1σ/2σ Bands', tier: 'T1', color: '#2dd4bf', q: 'What is VWAP Bands & Anchored VWAP (AVWAP)?' },
      { key: 'avwap', label: 'Anchored VWAP (Low)', tier: 'T2', color: '#f472b6', q: 'What is VWAP Bands & Anchored VWAP (AVWAP)?' },
      { key: 'volProfile', label: 'Volume Profile (VPOC)', tier: 'T2', color: '#a78bfa', q: 'What is Volume Profile (VPOC & Value Area)?' },
      { key: 'fib', label: 'Fibonacci Retrace', tier: 'T5', color: '#eab308', q: 'What is Fibonacci Retracement & Extension Levels?' },
      { key: 'pivots', label: 'Pivot Points (PP/R/S)', tier: 'T5', color: '#94a3b8', q: 'What is Pivot Points (Classic & Camarilla)?' },
    ],
  },
  {
    title: 'Slot 4 · Volume Pane',
    hint: 'First-Order Liquidity',
    items: [
      { key: 'volume', label: 'Volume Histogram', tier: 'T1', color: '#22c55e', q: 'What is Volume Histogram Confirmation & Climax Spikes?' },
    ],
  },
];

const LOWER_PANE_OPTIONS = [
  { key: 'none', label: 'Off (Clean)', tier: '', q: '' },
  { key: 'atr14', label: 'ATR (14)', tier: 'T1', q: 'What is Average True Range (ATR)?' },
  { key: 'rvol', label: 'RVOL (20)', tier: 'T1', q: 'What is Relative Volume (RVOL) Participation Ratio?' },
  { key: 'rsi14', label: 'RSI (14)', tier: 'T3', q: 'What is Relative Strength Index (RSI 14)?' },
  { key: 'macd', label: 'MACD (12,26,9)', tier: 'T3', q: 'What is MACD (Moving Average Convergence Divergence)?' },
  { key: 'adx', label: 'ADX / DMI (14)', tier: 'T3', q: 'What is ADX & DMI (Average Directional Index)?' },
  { key: 'obv', label: 'OBV', tier: 'T3', q: 'What is On-Balance Volume (OBV)?' },
  { key: 'mfi14', label: 'MFI (14)', tier: 'T4', q: 'What is Money Flow Index (MFI) & Chaikin Money Flow (CMF)?' },
  { key: 'cmf20', label: 'CMF (20)', tier: 'T4', q: 'What is Money Flow Index (MFI) & Chaikin Money Flow (CMF)?' },
  { key: 'roc14', label: 'ROC (14)', tier: 'T4', q: 'What is Rate of Change (ROC) & Time-Series Momentum?' },
  { key: 'zscore20', label: 'Z-Score (20)', tier: 'T4', q: 'What is Rolling Z-Score & Pair-Spread Mean Reversion?' },
  { key: 'stoch', label: 'Stochastic (%K/%D)', tier: 'T5', q: 'What is Stochastic Oscillator (%K & %D)?' },
  { key: 'willr14', label: 'Williams %R (14)', tier: 'T5', q: 'What is Williams %R & Commodity Channel Index (CCI)?' },
  { key: 'cci20', label: 'CCI (20)', tier: 'T5', q: 'What is Williams %R & Commodity Channel Index (CCI)?' },
];

const NON_OHLCV_DIRECTORY = [
  {
    title: 'Options Greeks, Volatility Surface & Flow',
    hint: 'Needs Full Options Chain',
    items: [
      { label: 'IV Rank (IVR) & IV Percentile (IVP)', tier: 'T1', q: 'What is IV Rank (IVR) & IV Percentile (IVP)?' },
      { label: 'First-Order Greeks (Δ, Γ, Θ, ν)', tier: 'T1', q: 'What is Delta and Gamma Sensitivity?' },
      { label: 'Expected Move (1-SD Straddle)', tier: 'T2', q: 'What is Expected Move (1-SD Straddle Implied Range)?' },
      { label: 'Volatility Term Structure & Skew', tier: 'T2', q: 'What is Volatility Term Structure & Option Skew?' },
      { label: 'Realized (HV) vs Implied Vol (VRP)', tier: 'T2', q: 'What is Realized Volatility (HV) vs. Implied Volatility (VRP)?' },
      { label: 'Dealer Gamma Exposure (GEX)', tier: 'T3', q: 'What is Dealer Gamma Exposure (GEX) & Zero-Gamma Flip?' },
      { label: 'Open Interest & Vol/OI Ratio', tier: 'T3', q: 'What is Open Interest (OI) & Volume-to-OI Ratio?' },
      { label: 'Put-Call Ratio (PCR)', tier: 'T3', q: 'What is Put-Call Ratio (Equity & Index PCR)?' },
      { label: '2nd-Order Greeks (Vanna/Charm/Vomma)', tier: 'T4', q: 'What is Second-Order Options Greeks (Vanna, Charm & Vomma)?' },
      { label: 'Max Pain (Expiration Strike)', tier: 'T5', q: 'What is Max Pain (Option Expiration Strike)?' },
      { label: 'Unusual Options Activity (UOA)', tier: 'T5', q: 'What is Unusual Options Activity (UOA) Sweeps?' },
    ],
  },
  {
    title: 'Market Breadth, Microstructure & Macro',
    hint: 'Needs Exchange / Macro Feed',
    items: [
      { label: 'Bid-Ask Spread & Level II Depth', tier: 'T1', q: 'What is Bid-Ask Liquidity Spread?' },
      { label: 'VIX, VVIX & CBOE SKEW', tier: 'T2', q: 'What is VIX, VVIX & CBOE SKEW Indices?' },
      { label: 'Relative Strength Line (vs SPY)', tier: 'T2', q: 'What is Relative Strength Line vs. Benchmark (RS Line)?' },
      { label: 'Advance-Decline Line & % > 50/200 SMA', tier: 'T3', q: 'What is NYSE Advance-Decline Line & % Above 50/200-SMA?' },
      { label: 'New Highs/Lows & McClellan Osc.', tier: 'T3', q: 'What is New Highs/Lows (NH/NL) & McClellan Oscillator?' },
      { label: 'NYSE TICK & TRIN (Arms Index)', tier: 'T3', q: 'What is NYSE TICK & TRIN (Arms Index)?' },
      { label: 'Cumulative Volume Delta (CVD)', tier: 'T3', q: 'What is Cumulative Volume Delta (CVD) & Footprint?' },
      { label: 'Yield Curve (2s10s) & Credit Spreads', tier: 'T3', q: 'What is Treasury Yield Curve (2s10s) & Credit Spreads?' },
      { label: 'DXY & Cross-Asset Sector Ratios', tier: 'T4', q: 'What is US Dollar Index (DXY) & Cross-Asset Rotation Ratios?' },
      { label: 'Dark Pool / Off-Exchange Prints', tier: 'T4', q: 'What is Dark Pool & Off-Exchange Block Print Monitors?' },
    ],
  },
  {
    title: 'Portfolio Risk, Sizing & Execution',
    hint: 'Computed in Pre-Trade & Review Tabs',
    items: [
      { label: 'Position Risk % & R-Multiple Sizing', tier: 'T1', q: 'What is Disciplined Position Sizing?' },
      { label: 'Trade Expectancy & Max Drawdown', tier: 'T1', q: 'What is Trade Expectancy (R-Multiple)?' },
      { label: 'Portfolio Beta-Weighted Delta (BWD)', tier: 'T2', q: 'What is Portfolio Beta-Weighted Delta (BWD)?' },
      { label: 'Slippage (bps) & Market Impact', tier: 'T2', q: 'What is Execution Slippage and Order-Book Depth?' },
      { label: 'Sharpe, Sortino, Calmar & Profit Factor', tier: 'T3', q: 'What is Sharpe, Sortino, Calmar Ratios & Profit Factor?' },
      { label: 'Value at Risk (VaR) & CVaR', tier: 'T4', q: 'What is Value at Risk (VaR) & Conditional VaR (CVaR)?' },
      { label: 'Half-Kelly Optimal Fraction', tier: 'T4', q: 'What is Half-Kelly Optimal Position Fraction?' },
    ],
  },
];

const ORTHOGONAL_PRESETS = {
  clean_core: {
    overlays: { sma20: true, sma50: true, levels: true, volume: true },
    lower: 'none',
    label: '🎯 Clean Core (SMA 20/50 + Plan Levels + Volume)',
  },
  vol_squeeze: {
    overlays: { ema9: true, ema21: true, bb: true, keltner: true, levels: true, volume: true },
    lower: 'atr14',
    label: '⚡ Volatility Squeeze (EMA 9/21 + Bollinger + Keltner + ATR 14)',
  },
  inst_fair_value: {
    overlays: { vwap: true, volProfile: true, levels: true, volume: true },
    lower: 'rsi14',
    label: '🏛️ Institutional Fair Value (VWAP ±σ + Volume Profile + RSI 14)',
  },
  trend_regime: {
    overlays: { sma50: true, sma200: true, supertrend: true, levels: true, volume: true },
    lower: 'adx',
    label: '📈 Trend & Regime Filter (SMA 50/200 + Supertrend + ADX/DMI 14)',
  },
};

function applyOrthogonalPreset(presetKey) {
  const p = ORTHOGONAL_PRESETS[presetKey];
  if (!p) return;
  Object.keys(candleOverlays).forEach((k) => { candleOverlays[k] = Boolean(p.overlays[k]); });
  activeLowerPane = p.lower;
  syncChartToolbarButtons();
  renderInstrumentStudioBody();
  renderCandlestickChart();
  if (candleData?.candles?.length) renderOhlcHud(candleData.candles.length - 1);
  toast(`Applied preset: ${p.label}`);
}

function syncChartToolbarButtons() {
  document.querySelectorAll('.chart-toggle[data-overlay]').forEach((btn) => {
    btn.classList.toggle('on', Boolean(candleOverlays[btn.dataset.overlay]));
  });
  const activeCount = Object.values(candleOverlays).filter(Boolean).length + (activeLowerPane !== 'none' ? 1 : 0);
  const studioBtn = document.getElementById('btnToggleInstrumentStudio');
  if (studioBtn) studioBtn.textContent = `📊 Instruments (${activeCount} on · 55 total) ▾`;
}

function updateOrthogonalityNotice() {
  const box = document.getElementById('chartOrthogonalityNotice');
  if (!box) return;
  const warnings = [];
  const activeTrends = ['sma20', 'sma50', 'sma200', 'ema9', 'ema21', 'supertrend', 'ichimoku', 'psar'].filter((k) => candleOverlays[k]);
  if (candleOverlays.ichimoku && (candleOverlays.sma20 || candleOverlays.sma50 || candleOverlays.ema9 || candleOverlays.ema21)) {
    warnings.push('Ichimoku Cloud is already a self-contained moving-average dashboard — stacking SMAs/EMAs adds clutter.');
  } else if (activeTrends.length >= 4) {
    warnings.push(`${activeTrends.length} trend overlays active simultaneously — keep 1–2 trend baselines for clean price visibility.`);
  }
  const activeEnvs = ['bb', 'keltner', 'donchian'].filter((k) => candleOverlays[k]);
  if (activeEnvs.length >= 3) {
    warnings.push('3 volatility channels active (Bollinger + Keltner + Donchian) — pair at most BB + Keltner for squeeze checks.');
  }
  if (['stoch', 'willr14', 'cci20'].includes(activeLowerPane)) {
    warnings.push(`Tier 5 Situational Oscillator (${activeLowerPane.toUpperCase()}): largely overlaps RSI(14) — note applicability limits in trending markets.`);
  }
  if (candleOverlays.sma200 && candleData?.candles?.length < 200) {
    warnings.push(`SMA 200 requires 200+ bars (current view has ${candleData.candles.length}) — switch timeframe to 1Y to view SMA 200.`);
  }

  if (warnings.length) {
    box.classList.add('active');
    box.innerHTML = `
      <span><b>⚖️ Orthogonality &amp; Applicability Note:</b> ${escHtml(warnings.join(' · '))}</span>
      <button type="button" class="explain-btn" data-explain="Why is stacking multiple correlated momentum oscillators misleading?">? Why Orthogonality Matters</button>
    `;
  } else {
    box.classList.remove('active');
    box.innerHTML = '';
  }
}

function renderInstrumentStudioBody() {
  const host = document.getElementById('instStudioBody');
  if (!host) return;
  if (instStudioTab === 'ref_directory') {
    host.innerHTML = `
      <div class="muted" style="font-size:11px;margin-bottom:8px;">
        These 28 instruments depend on data beyond a single stock's OHLCV bars (options chains, exchange-wide breadth, or multi-trade portfolios). Click any item to inspect its formal TBox definition, AST formula, and voice walkthrough in the <b>Online Trading Guide</b>:
      </div>
      <div class="inst-grid">
        ${NON_OHLCV_DIRECTORY.map((grp) => `
          <div class="inst-slot">
            <div class="inst-slot-title"><span>${escHtml(grp.title)}</span><span class="muted" style="font-size:9.5px;text-transform:none;">${escHtml(grp.hint)}</span></div>
            <div class="inst-items">
              ${grp.items.map((it) => `
                <button type="button" class="inst-pill" data-explain="${escHtml(it.q)}">
                  <span class="tier-tag ${it.tier.toLowerCase()}">${it.tier}</span>
                  <span>${escHtml(it.label)}</span>
                  <span style="color:#7dd3fc;">?</span>
                </button>
              `).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `;
    return;
  }

  host.innerHTML = `
    <div class="inst-grid">
      ${LIVE_OVERLAY_SLOTS.map((slot) => `
        <div class="inst-slot">
          <div class="inst-slot-title"><span>${escHtml(slot.title)}</span><span class="muted" style="font-size:9.5px;text-transform:none;">${escHtml(slot.hint)}</span></div>
          <div class="inst-items">
            ${slot.items.map((it) => {
              const on = Boolean(candleOverlays[it.key]);
              const tCls = it.tier === 'T5' ? 't5' : '';
              return `
                <span class="inst-pill ${on ? 'on' : ''} ${tCls}" data-studio-overlay="${escHtml(it.key)}">
                  <span class="tier-tag ${it.tier.toLowerCase()}">${it.tier}</span>
                  <span>${escHtml(it.label)}</span>
                  <button type="button" class="explain-btn" style="padding:0 4px;font-size:9.5px;" data-explain="${escHtml(it.q)}" title="Explain ${escHtml(it.label)}">?</button>
                </span>
              `;
            }).join('')}
          </div>
        </div>
      `).join('')}
      <div class="inst-slot" style="grid-column: 1 / -1;">
        <div class="inst-slot-title">
          <span>Slot 5 · Lower Diagnostic / Oscillator Pane (Pick 1 — Prevents Redundant Stacking)</span>
          <span class="muted" style="font-size:9.5px;text-transform:none;">Renders live sub-pane below Volume</span>
        </div>
        <div class="inst-items">
          ${LOWER_PANE_OPTIONS.map((opt) => {
            const on = activeLowerPane === opt.key;
            const tCls = opt.tier === 'T5' ? 't5' : '';
            return `
              <span class="inst-pill ${on ? 'on' : ''} ${tCls}" data-studio-lower="${escHtml(opt.key)}">
                ${opt.tier ? `<span class="tier-tag ${opt.tier.toLowerCase()}">${opt.tier}</span>` : ''}
                <span>${escHtml(opt.label)}</span>
                ${opt.q ? `<button type="button" class="explain-btn" style="padding:0 4px;font-size:9.5px;" data-explain="${escHtml(opt.q)}" title="Explain ${escHtml(opt.label)}">?</button>` : ''}
              </span>
            `;
          }).join('')}
        </div>
      </div>
    </div>
  `;

  host.querySelectorAll('[data-studio-overlay]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      if (ev.target?.closest?.('[data-explain]')) return;
      const key = el.dataset.studioOverlay;
      candleOverlays[key] = !candleOverlays[key];
      syncChartToolbarButtons();
      renderInstrumentStudioBody();
      renderCandlestickChart();
      if (candleData?.candles?.length) renderOhlcHud(candleData.candles.length - 1);
    });
  });
  host.querySelectorAll('[data-studio-lower]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      if (ev.target?.closest?.('[data-explain]')) return;
      activeLowerPane = el.dataset.studioLower;
      syncChartToolbarButtons();
      renderInstrumentStudioBody();
      renderCandlestickChart();
      if (candleData?.candles?.length) renderOhlcHud(candleData.candles.length - 1);
    });
  });
}

function renderDynamicLegend() {
  const leg = document.getElementById('chartDynamicLegend');
  if (!leg) return;
  const items = [
    `<span><span class="legend-dot" style="background:#22c55e;"></span>Bullish</span>`,
    `<span><span class="legend-dot" style="background:#ef4444;"></span>Bearish</span>`,
  ];
  const colorMap = [
    ['sma20', '#38bdf8', 'SMA 20'], ['sma50', '#f59e0b', 'SMA 50'], ['sma200', '#e2e8f0', 'SMA 200'],
    ['ema9', '#34d399', 'EMA 9'], ['ema21', '#fb7185', 'EMA 21'], ['supertrend', '#22c55e', 'Supertrend'],
    ['ichimoku', '#818cf8', 'Ichimoku Cloud'], ['psar', '#facc15', 'Parabolic SAR'],
    ['bb', '#c084fc', 'Bollinger (20,2σ)'], ['keltner', '#fb923c', 'Keltner (20,2×ATR)'], ['donchian', '#60a5fa', 'Donchian (20)'],
    ['vwap', '#2dd4bf', 'VWAP ±σ'], ['avwap', '#f472b6', 'Anchored VWAP'], ['volProfile', '#a78bfa', 'Volume Profile (VPOC/VA)'],
    ['fib', '#eab308', 'Fibonacci'], ['pivots', '#94a3b8', 'Pivots'],
    ['levels', '#38bdf8', 'Plan Levels (E/S/T)'],
  ];
  for (const [k, col, lbl] of colorMap) {
    if (candleOverlays[k]) items.push(`<span><span class="legend-dot" style="background:${col};"></span>${lbl}</span>`);
  }
  if (activeLowerPane !== 'none') {
    const opt = LOWER_PANE_OPTIONS.find((o) => o.key === activeLowerPane);
    if (opt) items.push(`<span style="color:#7dd3fc;"><b>Sub-Pane:</b> ${escHtml(opt.label)}</span>`);
  }
  leg.innerHTML = items.join('');
}

function formatCompactVol(v) {
  const n = Number(v || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function readPlanPriceLevels() {
  const strat = document.getElementById('f_strategy')?.value || 'long_stock';
  const entry = Number(document.getElementById('f_entry')?.value);
  const stop = Number(document.getElementById('f_stop')?.value);
  const target = Number(document.getElementById('f_target')?.value);
  const strike = Number(document.getElementById('f_strike')?.value);
  const breakeven = Number(lastVerdict?.computedMetrics?.breakeven);
  const levels = [];
  const isEq = strat === 'long_stock' || strat === 'short_stock' || strat === 'covered_call';
  if (isEq) {
    if (Number.isFinite(entry) && entry > 0) levels.push({ key: 'entry', label: 'ENTRY', price: entry, color: '#38bdf8' });
    if (Number.isFinite(stop) && stop > 0) levels.push({ key: 'stop', label: 'STOP', price: stop, color: '#ef4444' });
    if (strat !== 'covered_call' && Number.isFinite(target) && target > 0) levels.push({ key: 'target', label: 'TARGET', price: target, color: '#22c55e' });
    if (strat === 'covered_call' && Number.isFinite(strike) && strike > 0) levels.push({ key: 'strike', label: 'STRIKE', price: strike, color: '#a78bfa' });
  } else {
    if (Number.isFinite(strike) && strike > 0) levels.push({ key: 'strike', label: 'STRIKE', price: strike, color: '#a78bfa' });
  }
  if (Number.isFinite(breakeven) && breakeven > 0 && !levels.some((lv) => Math.abs(lv.price - breakeven) < 0.01)) {
    levels.push({ key: 'be', label: 'BE', price: breakeven, color: '#f59e0b' });
  }
  return levels;
}

function formatLowerReadout(idx) {
  if (!candleInd || activeLowerPane === 'none') return '';
  const k = activeLowerPane;
  if (k === 'atr14' && candleInd.atr14[idx] != null) return `ATR(14) $${candleInd.atr14[idx].toFixed(2)}`;
  if (k === 'rvol' && candleInd.rvol[idx] != null) return `RVOL ${candleInd.rvol[idx].toFixed(2)}×`;
  if (k === 'rsi14' && candleInd.rsi14[idx] != null) return `RSI(14) ${candleInd.rsi14[idx].toFixed(1)}`;
  if (k === 'macd' && candleInd.macd.macd[idx] != null) {
    const m = candleInd.macd.macd[idx].toFixed(2);
    const s = candleInd.macd.signal[idx] != null ? candleInd.macd.signal[idx].toFixed(2) : '—';
    return `MACD ${m} / Sig ${s}`;
  }
  if (k === 'adx' && candleInd.adx.adx[idx] != null) {
    return `ADX ${candleInd.adx.adx[idx].toFixed(1)} (+DI ${candleInd.adx.plusDi[idx]?.toFixed(1) ?? '—'} / -DI ${candleInd.adx.minusDi[idx]?.toFixed(1) ?? '—'})`;
  }
  if (k === 'obv' && candleInd.obv[idx] != null) return `OBV ${formatCompactVol(candleInd.obv[idx])}`;
  if (k === 'mfi14' && candleInd.mfi14[idx] != null) return `MFI(14) ${candleInd.mfi14[idx].toFixed(1)}`;
  if (k === 'cmf20' && candleInd.cmf20[idx] != null) return `CMF(20) ${candleInd.cmf20[idx].toFixed(3)}`;
  if (k === 'roc14' && candleInd.roc14[idx] != null) return `ROC(14) ${candleInd.roc14[idx].toFixed(2)}%`;
  if (k === 'zscore20' && candleInd.zscore20[idx] != null) return `Z(20) ${candleInd.zscore20[idx].toFixed(2)}σ`;
  if (k === 'stoch' && candleInd.stoch.k[idx] != null) return `Stoch %K ${candleInd.stoch.k[idx].toFixed(1)} / %D ${candleInd.stoch.d[idx]?.toFixed(1) ?? '—'}`;
  if (k === 'willr14' && candleInd.willr14[idx] != null) return `Will%R ${candleInd.willr14[idx].toFixed(1)}`;
  if (k === 'cci20' && candleInd.cci20[idx] != null) return `CCI(20) ${candleInd.cci20[idx].toFixed(1)}`;
  return '';
}

function renderOhlcHud(idx) {
  const hud = document.getElementById('chartOhlcHud');
  if (!hud || !candleData || !Array.isArray(candleData.candles) || !candleData.candles.length) return;
  const i = Math.max(0, Math.min(candleData.candles.length - 1, idx));
  const c = candleData.candles[i];
  const prevC = i > 0 ? candleData.candles[i - 1].c : c.o;
  const diff = c.c - prevC;
  const pct = prevC > 0 ? (diff / prevC) * 100 : 0;
  const up = c.c >= c.o;
  const col = up ? '#4ade80' : '#f87171';
  const s20 = candleSma20[i];
  const s50 = candleSma50[i];
  const vw = candleVwap[i];
  const atr = candleAtr14[i];
  const rsi = candleRsi14[i];
  const lowerTxt = formatLowerReadout(i);
  const sign = diff >= 0 ? '+' : '';
  const rsiCol = rsi != null ? (rsi >= 70 ? '#f87171' : (rsi <= 30 ? '#4ade80' : '#e2e8f0')) : '#94a3b8';
  hud.innerHTML = `
    <span style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
      <b>${escHtml(c.date)}</b>
      <span>O <b>$${c.o.toFixed(2)}</b></span>
      <span>H <b style="color:#4ade80;">$${c.h.toFixed(2)}</b></span>
      <span>L <b style="color:#f87171;">$${c.l.toFixed(2)}</b></span>
      <span>C <b style="color:${col};">$${c.c.toFixed(2)}</b></span>
      <span style="color:${col};">${sign}${diff.toFixed(2)} (${sign}${pct.toFixed(2)}%)</span>
      <span>Vol <b>${formatCompactVol(c.v)}</b></span>
    </span>
    <span style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      ${candleOverlays.sma20 && s20 != null ? `<span style="color:#38bdf8;">SMA20 $${s20.toFixed(2)}</span>` : ''}
      ${candleOverlays.sma50 && s50 != null ? `<span style="color:#f59e0b;">SMA50 $${s50.toFixed(2)}</span>` : ''}
      ${candleOverlays.vwap && vw != null ? `<span style="color:#2dd4bf;">VWAP $${vw.toFixed(2)}</span>` : ''}
      ${lowerTxt ? `<span style="color:#c4b5fd;font-weight:700;">${escHtml(lowerTxt)}</span>` : ''}
      ${atr != null ? `<button type="button" class="explain-btn" style="padding:1px 6px;font-size:10.5px;" data-explain="What is Average True Range (ATR)?">ATR(14) $${atr.toFixed(2)} ?</button>` : ''}
      ${rsi != null ? `<button type="button" class="explain-btn" style="padding:1px 6px;font-size:10.5px;color:${rsiCol};" data-explain="What is Relative Strength Index (RSI 14)?">RSI(14) ${rsi.toFixed(1)} ?</button>` : ''}
    </span>
  `;
}

function renderLowerDiagnosticPane(parts, { padL, W, padR, plotW, subTop, subH, n, xOf, bodyW }) {
  if (!candleInd || activeLowerPane === 'none') return;
  const k = activeLowerPane;
  const opt = LOWER_PANE_OPTIONS.find((o) => o.key === k) || { label: k.toUpperCase() };
  parts.push(`<line x1="${padL}" y1="${subTop - 6}" x2="${W - padR}" y2="${subTop - 6}" stroke="#334155" stroke-width="1" />`);
  parts.push(`<text x="${padL + 4}" y="${subTop + 6}" fill="#7dd3fc" font-size="9.5" font-weight="700" font-family="ui-monospace, monospace">${escHtml(opt.label)}</text>`);

  const drawSubLine = (arr, yFn, color, width = 1.5) => {
    const pts = [];
    for (let i = 0; i < n; i += 1) {
      if (arr[i] == null || !Number.isFinite(arr[i])) continue;
      pts.push(`${xOf(i).toFixed(1)},${yFn(arr[i]).toFixed(1)}`);
    }
    if (pts.length > 1) parts.push(`<polyline fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" points="${pts.join(' ')}" />`);
  };

  const drawRefLines = (refs, yFn) => {
    for (const [val, col, lbl] of refs) {
      const y = yFn(val);
      parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${col}" stroke-width="0.9" stroke-dasharray="3,3" opacity="0.65" />`);
      parts.push(`<text x="${W - padR + 6}" y="${(y + 3).toFixed(1)}" fill="${col}" font-size="9" font-family="ui-monospace, monospace">${lbl}</text>`);
    }
  };

  const rangeOf = (seriesList, fixedMin = null, fixedMax = null) => {
    let mn = fixedMin != null ? fixedMin : Infinity;
    let mx = fixedMax != null ? fixedMax : -Infinity;
    if (fixedMin == null || fixedMax == null) {
      for (const s of seriesList) {
        for (const v of s) {
          if (v == null || !Number.isFinite(v)) continue;
          if (fixedMin == null && v < mn) mn = v;
          if (fixedMax == null && v > mx) mx = v;
        }
      }
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx)) { mn = 0; mx = 1; }
    if (mx - mn < 1e-6) { mx += 1; mn -= 1; }
    const pad = (fixedMin == null && fixedMax == null) ? (mx - mn) * 0.1 : 0;
    const lo = mn - pad;
    const hi = mx + pad;
    const yFn = (v) => subTop + 10 + ((hi - v) / (hi - lo)) * (subH - 14);
    return { lo, hi, yFn };
  };

  if (k === 'rsi14' || k === 'mfi14') {
    const { yFn } = rangeOf([], 0, 100);
    const hiRef = k === 'rsi14' ? 70 : 80;
    const loRef = k === 'rsi14' ? 30 : 20;
    drawRefLines([[hiRef, '#f87171', String(hiRef)], [50, '#64748b', '50'], [loRef, '#4ade80', String(loRef)]], yFn);
    drawSubLine(k === 'rsi14' ? candleInd.rsi14 : candleInd.mfi14, yFn, '#38bdf8', 1.6);
  } else if (k === 'stoch') {
    const { yFn } = rangeOf([], 0, 100);
    drawRefLines([[80, '#f87171', '80'], [50, '#64748b', '50'], [20, '#4ade80', '20']], yFn);
    drawSubLine(candleInd.stoch.k, yFn, '#38bdf8', 1.5);
    drawSubLine(candleInd.stoch.d, yFn, '#f59e0b', 1.3);
  } else if (k === 'willr14') {
    const { yFn } = rangeOf([], -100, 0);
    drawRefLines([[-20, '#f87171', '-20'], [-50, '#64748b', '-50'], [-80, '#4ade80', '-80']], yFn);
    drawSubLine(candleInd.willr14, yFn, '#c084fc', 1.5);
  } else if (k === 'adx') {
    const { yFn } = rangeOf([], 0, 65);
    drawRefLines([[40, '#f59e0b', '40'], [25, '#94a3b8', '25']], yFn);
    drawSubLine(candleInd.adx.plusDi, yFn, '#22c55e', 1.2);
    drawSubLine(candleInd.adx.minusDi, yFn, '#ef4444', 1.2);
    drawSubLine(candleInd.adx.adx, yFn, '#f8fafc', 1.7);
  } else if (k === 'macd') {
    const { yFn } = rangeOf([candleInd.macd.macd, candleInd.macd.signal, candleInd.macd.hist]);
    const y0 = yFn(0);
    drawRefLines([[0, '#64748b', '0.0']], yFn);
    for (let i = 0; i < n; i += 1) {
      const h = candleInd.macd.hist[i];
      if (h == null) continue;
      const yv = yFn(h);
      const top = Math.min(y0, yv);
      const bh = Math.max(1, Math.abs(yv - y0));
      parts.push(`<rect x="${(xOf(i) - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bh.toFixed(1)}" fill="${h >= 0 ? 'rgba(34,197,94,0.45)' : 'rgba(239,68,68,0.45)'}" />`);
    }
    drawSubLine(candleInd.macd.macd, yFn, '#38bdf8', 1.5);
    drawSubLine(candleInd.macd.signal, yFn, '#f59e0b', 1.4);
  } else if (k === 'rvol') {
    const { hi, yFn } = rangeOf([candleInd.rvol], 0, null);
    drawRefLines([[2, '#f59e0b', '2.0x'], [1, '#64748b', '1.0x']], yFn);
    const y0 = yFn(0);
    for (let i = 0; i < n; i += 1) {
      const rv = candleInd.rvol[i];
      if (rv == null) continue;
      const yv = yFn(rv);
      const fill = rv >= 2 ? 'rgba(245,158,11,0.72)' : (rv >= 1 ? 'rgba(56,189,248,0.55)' : 'rgba(148,163,184,0.32)');
      parts.push(`<rect x="${(xOf(i) - bodyW / 2).toFixed(1)}" y="${yv.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${Math.max(1, y0 - yv).toFixed(1)}" fill="${fill}" />`);
    }
    parts.push(`<text x="${W - padR + 6}" y="${subTop + 14}" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${hi.toFixed(1)}x</text>`);
  } else if (k === 'cmf20') {
    const { yFn } = rangeOf([candleInd.cmf20], -0.5, 0.5);
    const y0 = yFn(0);
    drawRefLines([[0.2, '#4ade80', '+0.2'], [0, '#64748b', '0'], [-0.2, '#f87171', '-0.2']], yFn);
    for (let i = 0; i < n; i += 1) {
      const v = candleInd.cmf20[i];
      if (v == null) continue;
      const yv = yFn(Math.max(-0.5, Math.min(0.5, v)));
      parts.push(`<rect x="${(xOf(i) - bodyW / 2).toFixed(1)}" y="${Math.min(y0, yv).toFixed(1)}" width="${bodyW.toFixed(1)}" height="${Math.max(1, Math.abs(yv - y0)).toFixed(1)}" fill="${v >= 0 ? 'rgba(34,197,94,0.5)' : 'rgba(239,68,68,0.5)'}" />`);
    }
  } else if (k === 'zscore20') {
    const { yFn } = rangeOf([candleInd.zscore20], -3, 3);
    drawRefLines([[2, '#f87171', '+2σ'], [0, '#64748b', '0σ'], [-2, '#4ade80', '-2σ']], yFn);
    drawSubLine(candleInd.zscore20.map((v) => (v == null ? null : Math.max(-3, Math.min(3, v)))), yFn, '#a78bfa', 1.6);
  } else if (k === 'cci20') {
    const { yFn } = rangeOf([candleInd.cci20], -220, 220);
    drawRefLines([[100, '#f87171', '+100'], [0, '#64748b', '0'], [-100, '#4ade80', '-100']], yFn);
    drawSubLine(candleInd.cci20.map((v) => (v == null ? null : Math.max(-220, Math.min(220, v)))), yFn, '#facc15', 1.5);
  } else {
    // atr14, obv, roc14
    const series = k === 'atr14' ? candleInd.atr14 : (k === 'obv' ? candleInd.obv : candleInd.roc14);
    const { lo, hi, yFn } = rangeOf([series]);
    if (k === 'roc14') drawRefLines([[0, '#64748b', '0%']], yFn);
    const col = k === 'atr14' ? '#f59e0b' : (k === 'obv' ? '#2dd4bf' : '#38bdf8');
    drawSubLine(series, yFn, col, 1.6);
    const fmt = (v) => (k === 'atr14' ? `$${v.toFixed(2)}` : (k === 'obv' ? formatCompactVol(v) : `${v.toFixed(1)}%`));
    parts.push(`<text x="${W - padR + 6}" y="${subTop + 14}" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${fmt(hi)}</text>`);
    parts.push(`<text x="${W - padR + 6}" y="${subTop + subH - 2}" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${fmt(lo)}</text>`);
  }
}

function renderCandlestickChart() {
  const svg = document.getElementById('candleChartSvg');
  if (!svg) return;
  updateOrthogonalityNotice();
  renderDynamicLegend();

  if (!candleData || !Array.isArray(candleData.candles) || !candleData.candles.length || !candleInd) {
    svg.setAttribute('viewBox', '0 0 920 310');
    svg.innerHTML = `<text x="460" y="155" text-anchor="middle" fill="#94a3b8" font-size="13" font-family="ui-monospace, monospace">Loading candlestick data...</text>`;
    return;
  }

  const candles = candleData.candles;
  const n = candles.length;
  const hasLower = activeLowerPane !== 'none';
  const W = 920;
  const H = hasLower ? 415 : 310;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const padL = 12;
  const padR = 76;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const volOn = Boolean(candleOverlays.volume);
  const subH = hasLower ? 94 : 0;
  const volH = volOn ? 52 : 0;
  const priceTop = padT;
  const priceH = H - padT - padB - (volOn ? volH + 12 : 0) - (hasLower ? subH + 12 : 0);
  const priceBot = priceTop + priceH;
  const volTop = priceBot + 12;
  const subTop = volOn ? (volTop + volH + 12) : (priceBot + 12);

  let minP = Infinity;
  let maxP = -Infinity;
  let maxVol = 1;
  const includeSeries = (arr) => {
    for (let i = 0; i < n; i += 1) {
      const v = arr?.[i];
      if (v == null || !Number.isFinite(v)) continue;
      if (v < minP) minP = v;
      if (v > maxP) maxP = v;
    }
  };
  for (let i = 0; i < n; i += 1) {
    if (candles[i].l < minP) minP = candles[i].l;
    if (candles[i].h > maxP) maxP = candles[i].h;
    if (candles[i].v > maxVol) maxVol = candles[i].v;
  }
  if (candleOverlays.sma20) includeSeries(candleInd.sma20);
  if (candleOverlays.sma50) includeSeries(candleInd.sma50);
  if (candleOverlays.sma200) includeSeries(candleInd.sma200);
  if (candleOverlays.ema9) includeSeries(candleInd.ema9);
  if (candleOverlays.ema21) includeSeries(candleInd.ema21);
  if (candleOverlays.bb) { includeSeries(candleInd.bb.upper); includeSeries(candleInd.bb.lower); }
  if (candleOverlays.keltner) { includeSeries(candleInd.keltner.upper); includeSeries(candleInd.keltner.lower); }
  if (candleOverlays.donchian) { includeSeries(candleInd.donchian.upper); includeSeries(candleInd.donchian.lower); }
  if (candleOverlays.vwap) { includeSeries(candleInd.vwap.up2); includeSeries(candleInd.vwap.lo2); }
  if (candleOverlays.avwap) includeSeries(candleInd.avwap.line);
  if (candleOverlays.supertrend) includeSeries(candleInd.supertrend.line);
  if (candleOverlays.ichimoku) { includeSeries(candleInd.ichimoku.spanA); includeSeries(candleInd.ichimoku.spanB); }
  if (candleOverlays.psar) includeSeries(candleInd.psar.sar);

  const planLevels = candleOverlays.levels ? readPlanPriceLevels() : [];
  const baseSpan = Math.max(maxP - minP, maxP * 0.02, 1);
  const inRangeLevels = [];
  const offRangeLevels = [];
  for (const lv of planLevels) {
    if (lv.price >= minP - baseSpan * 0.65 && lv.price <= maxP + baseSpan * 0.65) {
      inRangeLevels.push(lv);
      if (lv.price < minP) minP = lv.price;
      if (lv.price > maxP) maxP = lv.price;
    } else {
      offRangeLevels.push(lv);
    }
  }

  const padRange = Math.max((maxP - minP) * 0.08, 0.5);
  minP = Math.max(0.01, minP - padRange);
  maxP += padRange;
  const span = Math.max(maxP - minP, 0.01);

  const yOf = (p) => priceTop + ((maxP - p) / span) * priceH;
  const stepX = plotW / Math.max(n, 1);
  const xOf = (i) => padL + stepX * (i + 0.5);
  const bodyW = Math.max(2, Math.min(11, stepX * 0.64));

  const parts = [];

  // Subtle horizontal price grid + right-side Y-axis labels
  const yTicks = 5;
  for (let t = 0; t <= yTicks; t += 1) {
    const frac = t / yTicks;
    const price = maxP - frac * span;
    const y = priceTop + frac * priceH;
    parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1" stroke-dasharray="${t === yTicks ? '' : '3,3'}" />`);
    parts.push(`<text x="${W - padR + 6}" y="${(y + 3.5).toFixed(1)}" fill="#94a3b8" font-size="10.5" font-family="ui-monospace, monospace">$${price.toFixed(2)}</text>`);
  }

  // Volume Profile (horizontal bars along right edge + VPOC & Value Area)
  if (candleOverlays.volProfile && candleInd.volProfile?.bins?.length) {
    const vp = candleInd.volProfile;
    const maxW = Math.min(110, plotW * 0.16);
    for (const b of vp.bins) {
      const y1 = yOf(b.high);
      const y2 = yOf(b.low);
      const bw = Math.max(1, (b.vol / vp.maxBinVol) * maxW);
      const inVa = b.mid >= vp.val && b.mid <= vp.vah;
      const fill = inVa ? 'rgba(167,139,250,0.26)' : 'rgba(148,163,184,0.14)';
      parts.push(`<rect x="${(W - padR - bw).toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1.5, y2 - y1 - 0.8).toFixed(1)}" fill="${fill}" />`);
    }
    if (vp.vpoc != null) {
      const yp = yOf(vp.vpoc);
      parts.push(`<line x1="${padL}" y1="${yp.toFixed(1)}" x2="${W - padR}" y2="${yp.toFixed(1)}" stroke="#a78bfa" stroke-width="1.3" stroke-dasharray="5,3" opacity="0.85" />`);
      parts.push(`<text x="${W - padR - 6}" y="${(yp - 3).toFixed(1)}" text-anchor="end" fill="#c4b5fd" font-size="9.5" font-family="ui-monospace, monospace">VPOC $${vp.vpoc.toFixed(2)}</text>`);
    }
  }

  // Risk & Reward shading between Entry/Stop/Target
  const lvEntry = inRangeLevels.find((l) => l.key === 'entry');
  const lvStop = inRangeLevels.find((l) => l.key === 'stop');
  const lvTarget = inRangeLevels.find((l) => l.key === 'target');
  if (lvEntry && lvTarget) {
    const y1 = Math.min(yOf(lvEntry.price), yOf(lvTarget.price));
    const y2 = Math.max(yOf(lvEntry.price), yOf(lvTarget.price));
    parts.push(`<rect x="${padL}" y="${y1.toFixed(1)}" width="${plotW}" height="${Math.max(1, y2 - y1).toFixed(1)}" fill="rgba(34,197,94,0.06)" />`);
  }
  if (lvEntry && lvStop) {
    const y1 = Math.min(yOf(lvEntry.price), yOf(lvStop.price));
    const y2 = Math.max(yOf(lvEntry.price), yOf(lvStop.price));
    parts.push(`<rect x="${padL}" y="${y1.toFixed(1)}" width="${plotW}" height="${Math.max(1, y2 - y1).toFixed(1)}" fill="rgba(239,68,68,0.07)" />`);
  }

  const drawBand = (upArr, loArr, stroke, fill, dash = '4,3') => {
    const upPts = [];
    const loPts = [];
    for (let i = 0; i < n; i += 1) {
      if (upArr[i] == null || loArr[i] == null) continue;
      upPts.push(`${xOf(i).toFixed(1)},${yOf(upArr[i]).toFixed(1)}`);
      loPts.push(`${xOf(i).toFixed(1)},${yOf(loArr[i]).toFixed(1)}`);
    }
    if (upPts.length > 1) {
      if (fill) parts.push(`<polygon points="${[...upPts, ...loPts.slice().reverse()].join(' ')}" fill="${fill}" />`);
      parts.push(`<polyline fill="none" stroke="${stroke}" stroke-width="1.2" stroke-dasharray="${dash}" opacity="0.86" points="${upPts.join(' ')}" />`);
      parts.push(`<polyline fill="none" stroke="${stroke}" stroke-width="1.2" stroke-dasharray="${dash}" opacity="0.86" points="${loPts.join(' ')}" />`);
    }
  };
  const drawLine = (series, color, width = 1.55, dash = '') => {
    const pts = [];
    for (let i = 0; i < n; i += 1) {
      if (series[i] == null || !Number.isFinite(series[i])) continue;
      pts.push(`${xOf(i).toFixed(1)},${yOf(series[i]).toFixed(1)}`);
    }
    if (pts.length > 1) {
      parts.push(`<polyline fill="none" stroke="${color}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ''} stroke-linejoin="round" stroke-linecap="round" opacity="0.92" points="${pts.join(' ')}" />`);
    }
  };

  // Channel & Cloud overlays behind candles
  if (candleOverlays.bb) drawBand(candleInd.bb.upper, candleInd.bb.lower, '#c084fc', 'rgba(192,132,252,0.08)');
  if (candleOverlays.keltner) drawBand(candleInd.keltner.upper, candleInd.keltner.lower, '#fb923c', 'rgba(251,146,60,0.06)', '2,2');
  if (candleOverlays.donchian) drawBand(candleInd.donchian.upper, candleInd.donchian.lower, '#60a5fa', 'rgba(96,165,250,0.05)', '5,3');
  if (candleOverlays.vwap) {
    drawBand(candleInd.vwap.up2, candleInd.vwap.lo2, '#2dd4bf', 'rgba(45,212,191,0.04)', '2,4');
    drawBand(candleInd.vwap.up1, candleInd.vwap.lo1, '#2dd4bf', '', '4,4');
  }
  if (candleOverlays.ichimoku) {
    drawBand(candleInd.ichimoku.spanA, candleInd.ichimoku.spanB, '#818cf8', 'rgba(129,140,248,0.12)', '3,2');
    drawLine(candleInd.ichimoku.tenkan, '#38bdf8', 1.2);
    drawLine(candleInd.ichimoku.kijun, '#f43f5e', 1.2);
  }
  if (candleOverlays.fib && candleInd.fib?.length) {
    for (const f of candleInd.fib) {
      const fy = yOf(f.price);
      parts.push(`<line x1="${padL}" y1="${fy.toFixed(1)}" x2="${W - padR}" y2="${fy.toFixed(1)}" stroke="#eab308" stroke-width="0.9" stroke-dasharray="3,4" opacity="0.6" />`);
      parts.push(`<text x="${padL + 4}" y="${(fy - 2.5).toFixed(1)}" fill="#fde047" font-size="9" font-family="ui-monospace, monospace">${f.label} ($${f.price.toFixed(2)})</text>`);
    }
  }
  if (candleOverlays.pivots && candleInd.pivots?.length) {
    for (const pv of candleInd.pivots) {
      if (pv.price < minP || pv.price > maxP) continue;
      const py = yOf(pv.price);
      parts.push(`<line x1="${padL}" y1="${py.toFixed(1)}" x2="${W - padR}" y2="${py.toFixed(1)}" stroke="${pv.color}" stroke-width="0.9" stroke-dasharray="2,3" opacity="0.7" />`);
      parts.push(`<text x="${W - padR - 4}" y="${(py - 2.5).toFixed(1)}" text-anchor="end" fill="${pv.color}" font-size="9" font-family="ui-monospace, monospace">${pv.label} $${pv.price.toFixed(2)}</text>`);
    }
  }

  // Volume pane
  if (volOn && volH > 12) {
    parts.push(`<line x1="${padL}" y1="${volTop - 4}" x2="${W - padR}" y2="${volTop - 4}" stroke="#1e293b" stroke-width="1" />`);
    parts.push(`<text x="${W - padR + 6}" y="${volTop + 8}" fill="#64748b" font-size="9.5" font-family="ui-monospace, monospace">VOL ${formatCompactVol(maxVol)}</text>`);
    for (let i = 0; i < n; i += 1) {
      const c = candles[i];
      const cx = xOf(i);
      const vh = Math.max(1, (c.v / maxVol) * (volH - 4));
      const vy = volTop + volH - vh;
      const vFill = c.c >= c.o ? 'rgba(34,197,94,0.34)' : 'rgba(239,68,68,0.34)';
      parts.push(`<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${vy.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${vh.toFixed(1)}" fill="${vFill}" />`);
    }
  }

  // Candlesticks (wicks + bodies)
  for (let i = 0; i < n; i += 1) {
    const c = candles[i];
    const cx = xOf(i);
    const up = c.c >= c.o;
    const stroke = up ? '#22c55e' : '#ef4444';
    const yHigh = yOf(c.h);
    const yLow = yOf(c.l);
    const yOpen = yOf(c.o);
    const yClose = yOf(c.c);
    const yTop = Math.min(yOpen, yClose);
    const bh = Math.max(1.5, Math.abs(yClose - yOpen));
    parts.push(`<line x1="${cx.toFixed(1)}" y1="${yHigh.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yLow.toFixed(1)}" stroke="${stroke}" stroke-width="${n > 150 ? 1 : 1.3}" />`);
    parts.push(`<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bh.toFixed(1)}" fill="${stroke}" rx="0.6" />`);
  }

  // Foreground Trend & Fair Value lines
  if (candleOverlays.sma20) drawLine(candleInd.sma20, '#38bdf8', 1.6);
  if (candleOverlays.sma50) drawLine(candleInd.sma50, '#f59e0b', 1.6);
  if (candleOverlays.sma200) drawLine(candleInd.sma200, '#e2e8f0', 1.7);
  if (candleOverlays.ema9) drawLine(candleInd.ema9, '#34d399', 1.4);
  if (candleOverlays.ema21) drawLine(candleInd.ema21, '#fb7185', 1.4);
  if (candleOverlays.vwap) drawLine(candleInd.vwap.vwap, '#2dd4bf', 1.85);
  if (candleOverlays.avwap) drawLine(candleInd.avwap.line, '#f472b6', 1.7, '4,2');

  if (candleOverlays.supertrend) {
    for (let i = 1; i < n; i += 1) {
      const p1 = candleInd.supertrend.line[i - 1];
      const p2 = candleInd.supertrend.line[i];
      if (p1 == null || p2 == null) continue;
      if (candleInd.supertrend.dir[i] !== candleInd.supertrend.dir[i - 1]) continue;
      const stCol = candleInd.supertrend.dir[i] === 1 ? '#22c55e' : '#ef4444';
      parts.push(`<line x1="${xOf(i - 1).toFixed(1)}" y1="${yOf(p1).toFixed(1)}" x2="${xOf(i).toFixed(1)}" y2="${yOf(p2).toFixed(1)}" stroke="${stCol}" stroke-width="1.9" />`);
    }
  }
  if (candleOverlays.psar) {
    for (let i = 0; i < n; i += 1) {
      const sv = candleInd.psar.sar[i];
      if (sv == null) continue;
      const col = candleInd.psar.dir[i] === 1 ? '#facc15' : '#fb7185';
      parts.push(`<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(sv).toFixed(1)}" r="${n > 150 ? 1.4 : 2.1}" fill="${col}" />`);
    }
  }

  // Last market price dotted reference line + right pill
  const lastCandle = candles[n - 1];
  const lastY = yOf(lastCandle.c);
  const lastColor = lastCandle.c >= lastCandle.o ? '#22c55e' : '#ef4444';
  parts.push(`<line x1="${padL}" y1="${lastY.toFixed(1)}" x2="${W - padR}" y2="${lastY.toFixed(1)}" stroke="${lastColor}" stroke-width="1" stroke-dasharray="2,3" opacity="0.7" />`);
  parts.push(`<rect x="${W - padR + 2}" y="${(lastY - 8.5).toFixed(1)}" width="71" height="17" rx="3" fill="${lastColor}" />`);
  parts.push(`<text x="${W - padR + 37.5}" y="${(lastY + 3.5).toFixed(1)}" text-anchor="middle" fill="#052e16" font-weight="800" font-size="10.5" font-family="ui-monospace, monospace">$${lastCandle.c.toFixed(2)}</text>`);

  // Trade Plan horizontal level lines
  for (const lv of inRangeLevels) {
    const ly = yOf(lv.price);
    parts.push(`<line x1="${padL}" y1="${ly.toFixed(1)}" x2="${W - padR}" y2="${ly.toFixed(1)}" stroke="${lv.color}" stroke-width="1.4" stroke-dasharray="6,4" />`);
    const tagTxt = `${lv.label} $${lv.price.toFixed(2)}`;
    const tagW = Math.max(72, tagTxt.length * 6.4 + 10);
    parts.push(`<rect x="${padL + 6}" y="${(ly - 15).toFixed(1)}" width="${tagW.toFixed(0)}" height="14" rx="3" fill="rgba(11,18,32,0.88)" stroke="${lv.color}" stroke-width="0.9" />`);
    parts.push(`<text x="${padL + 11}" y="${(ly - 5).toFixed(1)}" fill="${lv.color}" font-size="9.5" font-weight="700" font-family="ui-monospace, monospace">${escHtml(tagTxt)}</text>`);
  }

  if (offRangeLevels.length) {
    const summary = offRangeLevels.map((l) => `${l.label} $${l.price.toFixed(2)}`).join(' · ');
    parts.push(`<rect x="${padL + 6}" y="${priceTop + 4}" width="${Math.min(plotW - 12, Math.max(260, summary.length * 6.3 + 170))}" height="18" rx="4" fill="rgba(245,158,11,0.16)" stroke="rgba(245,158,11,0.55)" stroke-width="0.9" />`);
    parts.push(`<text x="${padL + 13}" y="${priceTop + 16}" fill="#fcd34d" font-size="10" font-family="ui-monospace, monospace">Plan outside chart range (${escHtml(summary)}) — click ↻ Sync Entry</text>`);
  }

  // Dedicated Lower Diagnostic Sub-Pane
  if (hasLower) {
    renderLowerDiagnosticPane(parts, { padL, W, padR, plotW, subTop, subH, n, xOf, bodyW });
  }

  // X-axis date ticks
  const xTickCount = Math.min(6, n);
  for (let k = 0; k < xTickCount; k += 1) {
    const idx = xTickCount === 1 ? 0 : Math.round((k * (n - 1)) / (xTickCount - 1));
    const cx = xOf(idx);
    const lbl = candleData.isIntraday ? candles[idx].date : candles[idx].date.replace(/,\s*\d{4}$/, '');
    parts.push(`<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="#64748b" font-size="10" font-family="ui-monospace, monospace">${escHtml(lbl)}</text>`);
  }

  // Synchronized Crosshair + transparent hit rect
  parts.push(`<g id="candleCrosshair" style="display:none;pointer-events:none;">
    <line id="chVLine" x1="0" y1="${priceTop}" x2="0" y2="${H - padB}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3,3" />
    <line id="chHLine" x1="${padL}" y1="0" x2="${W - padR}" y2="0" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3,3" />
    <circle id="chDot" cx="0" cy="0" r="3.5" fill="#38bdf8" stroke="#0b1220" stroke-width="1.5" />
  </g>`);
  parts.push(`<rect id="candleHitRect" x="${padL}" y="${priceTop}" width="${plotW}" height="${H - padT - padB}" fill="transparent" />`);

  svg.innerHTML = parts.join('');
  candleLayout = { W, H, padL, padR, padT, padB, plotW, stepX, n, yOf, xOf };

  const hitRect = document.getElementById('candleHitRect');
  const chGroup = document.getElementById('candleCrosshair');
  const chV = document.getElementById('chVLine');
  const chH = document.getElementById('chHLine');
  const chDot = document.getElementById('chDot');

  const handlePointer = (clientX) => {
    if (!candleLayout || !candleData?.candles?.length) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((clientX - rect.left) / rect.width) * W;
    const rawIdx = Math.floor((svgX - padL) / stepX);
    const idx = Math.max(0, Math.min(n - 1, rawIdx));
    const c = candleData.candles[idx];
    const cx = xOf(idx);
    const cy = yOf(c.c);
    if (chGroup && chV && chH && chDot) {
      chGroup.style.display = '';
      chV.setAttribute('x1', cx.toFixed(1));
      chV.setAttribute('x2', cx.toFixed(1));
      chH.setAttribute('y1', cy.toFixed(1));
      chH.setAttribute('y2', cy.toFixed(1));
      chDot.setAttribute('cx', cx.toFixed(1));
      chDot.setAttribute('cy', cy.toFixed(1));
    }
    renderOhlcHud(idx);
  };

  if (hitRect) {
    hitRect.addEventListener('mousemove', (ev) => handlePointer(ev.clientX));
    hitRect.addEventListener('touchmove', (ev) => {
      if (ev.touches?.[0]) handlePointer(ev.touches[0].clientX);
    }, { passive: true });
    hitRect.addEventListener('mouseleave', () => {
      if (chGroup) chGroup.style.display = 'none';
      renderOhlcHud(n - 1);
    });
  }
}

async function loadCandlestickChart({ symbol, range } = {}) {
  const symInput = (symbol || document.getElementById('f_symbol')?.value || 'AAPL').trim().toUpperCase() || 'AAPL';
  const rng = range || candleRange || '3mo';
  candleRange = rng;
  const seq = ++candleFetchSeq;

  const symEl = document.getElementById('chartSymLabel');
  const pillEl = document.getElementById('chartSourcePill');
  if (symEl) symEl.textContent = symInput;
  if (pillEl) {
    pillEl.textContent = 'LOADING...';
    pillEl.className = 'pill warn';
  }

  const anchorRaw = Number(document.getElementById('f_entry')?.value) || Number(document.getElementById('f_strike')?.value) || '';
  const url = `/api/market/candles?symbol=${encodeURIComponent(symInput)}&range=${encodeURIComponent(rng)}${anchorRaw ? `&anchor=${encodeURIComponent(anchorRaw)}` : ''}`;

  try {
    const resp = await fetch(url);
    const data = await resp.json();
    if (seq !== candleFetchSeq) return;
    if (!resp.ok || !Array.isArray(data?.candles) || !data.candles.length) {
      throw new Error(data?.error || `HTTP ${resp.status}`);
    }
    candleData = data;
    candleInd = computeAllChartIndicators(data.candles);
    candleSma20 = candleInd.sma20;
    candleSma50 = candleInd.sma50;
    candleVwap = candleInd.vwap.vwap;
    candleAtr14 = candleInd.atr14;
    candleRsi14 = candleInd.rsi14;

    const exchEl = document.getElementById('chartExchLabel');
    const pxEl = document.getElementById('chartLastPrice');
    const chgEl = document.getElementById('chartLastChange');
    if (symEl) symEl.textContent = data.symbol || symInput;
    if (exchEl) exchEl.textContent = `${data.exchangeName || 'US'} · ${data.interval.toUpperCase()}`;
    if (pxEl) pxEl.textContent = `$${Number(data.regularMarketPrice || 0).toFixed(2)}`;
    if (chgEl) {
      const ch = Number(data.change || 0);
      const cp = Number(data.changePct || 0);
      const sign = ch >= 0 ? '+' : '';
      chgEl.textContent = `${sign}$${ch.toFixed(2)} (${sign}${cp.toFixed(2)}%)`;
      chgEl.className = `chart-chg ${ch >= 0 ? 'up' : 'down'}`;
    }
    if (pillEl) {
      const isLive = data.source === 'yahoo_live';
      pillEl.textContent = isLive ? '● LIVE MARKET' : '○ SIMULATED FEED';
      pillEl.className = `pill ${isLive ? 'ok' : 'warn'}`;
    }
    renderCandlestickChart();
    renderOhlcHud(data.candles.length - 1);
  } catch (err) {
    if (seq !== candleFetchSeq) return;
    if (pillEl) {
      pillEl.textContent = 'FEED ERROR';
      pillEl.className = 'pill bad';
    }
    const svg = document.getElementById('candleChartSvg');
    if (svg) svg.innerHTML = `<text x="460" y="155" text-anchor="middle" fill="#fca5a5" font-size="13" font-family="ui-monospace, monospace">Chart unavailable: ${escHtml(err?.message || err)}</text>`;
  }
}

function syncPlanEntryToLastCandle() {
  if (!candleData || !candleData.regularMarketPrice) {
    toast('Waiting for live price candle to load...');
    return;
  }
  const px = Number(candleData.regularMarketPrice);
  const strat = document.getElementById('f_strategy')?.value || 'long_stock';
  if (strat === 'long_stock' || strat === 'short_stock' || strat === 'covered_call') {
    const entryEl = document.getElementById('f_entry');
    const stopEl = document.getElementById('f_stop');
    const targetEl = document.getElementById('f_target');
    if (entryEl) entryEl.value = px.toFixed(2);
    if (strat === 'long_stock' || strat === 'covered_call') {
      const curStop = Number(stopEl?.value);
      const curTarget = Number(targetEl?.value);
      if (stopEl && (!curStop || curStop >= px || curStop < px * 0.65)) stopEl.value = (px * 0.97).toFixed(2);
      if (targetEl && strat === 'long_stock' && (!curTarget || curTarget <= px || curTarget > px * 1.6)) targetEl.value = (px * 1.075).toFixed(2);
    } else if (strat === 'short_stock') {
      const curStop = Number(stopEl?.value);
      const curTarget = Number(targetEl?.value);
      if (stopEl && (!curStop || curStop <= px || curStop > px * 1.35)) stopEl.value = (px * 1.03).toFixed(2);
      if (targetEl && (!curTarget || curTarget >= px || curTarget < px * 0.6)) targetEl.value = (px * 0.925).toFixed(2);
    }
    if (strat === 'covered_call') {
      const strikeEl = document.getElementById('f_strike');
      if (strikeEl) strikeEl.value = String(Math.ceil((px * 1.04) / 5) * 5);
    }
    toast(`Synced ${candleData.symbol} Entry to live $${px.toFixed(2)} and refreshed plan levels.`);
  } else {
    const strikeEl = document.getElementById('f_strike');
    const step = px >= 200 ? 5 : 1;
    const roundedStrike = Math.round(px / step) * step;
    if (strikeEl) strikeEl.value = String(roundedStrike);
    toast(`Synced ${candleData.symbol} Option Strike near live $${px.toFixed(2)} ($${roundedStrike}).`);
  }
  evaluateGate().then(() => renderCandlestickChart());
}

// Wire DOM events
document.querySelectorAll('nav.tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'autopsyTab' || btn.dataset.tab === 'commitmentsTab') refreshScoreboard();
    updateTutorScreenContext();
  });
});

document.querySelectorAll('#factorChips .chip').forEach((chip) => {
  chip.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('[data-explain]')) return;
    chip.classList.toggle('on');
  });
});
document.getElementById('f_strategy').addEventListener('change', () => {
  updateStrategyVisibility();
  updateTutorScreenContext();
  renderCandlestickChart();
});
document.getElementById('f_symbol').addEventListener('input', () => {
  updateTutorScreenContext();
  clearTimeout(candleSymbolTimer);
  candleSymbolTimer = setTimeout(() => loadCandlestickChart(), 380);
});
['f_entry', 'f_stop', 'f_target', 'f_strike'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('input', () => renderCandlestickChart());
});
document.querySelectorAll('#chartTimeframes .tf-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#chartTimeframes .tf-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    loadCandlestickChart({ range: btn.dataset.range });
  });
});
document.querySelectorAll('.chart-toggle[data-overlay]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.overlay;
    candleOverlays[key] = !candleOverlays[key];
    syncChartToolbarButtons();
    renderInstrumentStudioBody();
    renderCandlestickChart();
    if (candleData?.candles?.length) renderOhlcHud(candleData.candles.length - 1);
  });
});
document.getElementById('btnToggleInstrumentStudio')?.addEventListener('click', () => {
  const dr = document.getElementById('instrumentStudioDrawer');
  if (!dr) return;
  dr.classList.toggle('open');
  if (dr.classList.contains('open')) renderInstrumentStudioBody();
});
document.getElementById('btnCloseInstrumentStudio')?.addEventListener('click', () => {
  document.getElementById('instrumentStudioDrawer')?.classList.remove('open');
});
document.querySelectorAll('[data-inst-preset]').forEach((btn) => {
  btn.addEventListener('click', () => applyOrthogonalPreset(btn.dataset.instPreset));
});
document.querySelectorAll('[data-inst-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    instStudioTab = btn.dataset.instTab;
    document.querySelectorAll('[data-inst-tab]').forEach((b) => b.classList.toggle('active', b === btn));
    renderInstrumentStudioBody();
  });
});
const btnSyncEntryToLast = document.getElementById('btnSyncEntryToLast');
if (btnSyncEntryToLast) btnSyncEntryToLast.addEventListener('click', syncPlanEntryToLastCandle);

document.getElementById('f_venue').addEventListener('change', evaluateGate);
document.getElementById('btnEvaluateGate').addEventListener('click', () => {
  evaluateGate().then(() => renderCandlestickChart());
});
document.getElementById('btnSignIn').addEventListener('click', () => ensureSignedIn());
document.getElementById('btnSignOut').addEventListener('click', () => signOut(auth));
document.getElementById('btnToggleMode').addEventListener('click', () => setMode(activeMode === 'PAPER' ? 'LIVE' : 'PAPER'));

const btnToggleTutor = document.getElementById('btnToggleTutor');
if (btnToggleTutor) btnToggleTutor.addEventListener('click', () => setTutorOpen(!tutorOpen));

const btnExplainCurrentScreen = document.getElementById('btnExplainCurrentScreen');
if (btnExplainCurrentScreen) btnExplainCurrentScreen.addEventListener('click', explainCurrentScreen);

const btnExplainStrategy = document.getElementById('btnExplainStrategy');
if (btnExplainStrategy) {
  btnExplainStrategy.addEventListener('click', () => {
    const stratKey = document.getElementById('f_strategy')?.value || 'long_stock';
    const meta = STRATEGY_EXPLAIN_MAP[stratKey] || STRATEGY_EXPLAIN_MAP.long_stock;
    askTradingTutor(meta.query, { openSidebar: true });
  });
}

const btnExplainProcessOutcome = document.getElementById('btnExplainProcessOutcome');
if (btnExplainProcessOutcome) {
  btnExplainProcessOutcome.addEventListener('click', () => {
    askTradingTutor('What is Process vs. Outcome Separation?', { openSidebar: true });
  });
}

const tutorForm = document.getElementById('tutorForm');
if (tutorForm) {
  tutorForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = document.getElementById('tutorInput')?.value || '';
    askTradingTutor(q, { openSidebar: true });
  });
}

document.querySelectorAll('[data-preset]').forEach((btn) => btn.addEventListener('click', () => {
  loadPreset(btn.dataset.preset);
  updateTutorScreenContext();
  loadCandlestickChart();
}));
document.querySelectorAll('[data-sample-csv]').forEach((btn) => btn.addEventListener('click', () => importCsv({ sampleName: btn.dataset.sampleCsv })));
document.getElementById('btnImportCsv').addEventListener('click', () => importCsv({ csvText: document.getElementById('csvPasteArea').value }));
document.querySelectorAll('[data-sb-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    scoreboardModeFilter = btn.dataset.sbMode;
    document.querySelectorAll('[data-sb-mode]').forEach((b) => b.classList.toggle('primary', b === btn));
    refreshScoreboard();
  });
});

fetch('/api/commitments/defaults').then((r) => r.json()).then((d) => {
  defaultCommitments = d.commitments || [];
  renderCommitments();
  evaluateGate().then(() => renderCandlestickChart());
}).catch(() => {});

fetch('/api/alpaca/status').then((r) => r.json()).then((ap) => {
  const box = document.getElementById('alpacaInfoBox');
  if (box) box.textContent = `Paper endpoint locked (${ap.baseUrl}) · Status: ${ap.configured ? 'Connected' : 'Ready for Paper Keys'}`;
}).catch(() => {});

fetch('/api/tutor/status').then((r) => r.json()).then((st) => {
  if (st.directorUrl) tutorDirectorUrl = st.directorUrl;
  const pill = document.getElementById('tutorStatusPill');
  if (pill) {
    pill.textContent = st.online ? `LIVE · ${st.slmMode || 'ONLINE'}` : 'OFFLINE';
    pill.className = `pill ${st.online ? 'ok' : 'warn'}`;
  }
  const openLink = document.getElementById('tutorFullStageLink');
  if (openLink) {
    openLink.href = '/director/?domain=online_trading';
    openLink.setAttribute('data-open-stage', '/director/?domain=online_trading');
  }
}).catch(() => {});

// ---------------------------------------------------------------------------
// Screenshot Snap / Snip / Paste + Strict Knowledge (TBox) vs. Info (ABox)
// ---------------------------------------------------------------------------
let activeScreenshotCtx = null;
let liveTboxGraph = null;
let adminTboxFormVisible = false;

const OPEN_WORLD_TBOX_TEMPLATES = [
  {
    match: /\b(?:rsi|relative\s+strength\s+index)\b/i,
    concept: {
      key: 'relative_strength_index_rsi',
      name: 'Relative Strength Index (RSI)',
      aliases: ['RSI', 'RSI 14', 'Relative Strength Index', 'Overbought Oversold Oscillator'],
      description: 'Bounded 0-to-100 momentum oscillator measuring the speed and magnitude of recent price gains relative to recent losses over a rolling window (commonly 14 periods).',
      genus: 'Bounded Price-Momentum Oscillator Indicator',
      differentia: 'normalizes the ratio of average upward closes to average downward closes onto a 0-to-100 scale to characterize momentum regimes and divergence without guaranteeing reversals',
      canonical: 'Relative Strength Index (RSI) scales average recent gains against average recent losses from 0 to 100; readings above 70 or below 30 reflect strong momentum extremes rather than automatic turning points.',
      invariants: ['In strong sustained trends, RSI can stay above 70 or below 30 for extended periods; extreme readings alone do not guarantee an immediate reversal.'],
    },
    edges: [{
      dst: 'simple_moving_average_sma',
      relation: 'CONTRASTS_WITH',
      rationale: 'SMA tracks price trend level directly, whereas RSI normalizes momentum speed onto a bounded 0-to-100 oscillator scale.',
    }],
  },
  {
    match: /\b(?:macd|moving\s+average\s+convergence)\b/i,
    concept: {
      key: 'macd_momentum_convergence',
      name: 'MACD (Moving Average Convergence Divergence)',
      aliases: ['MACD', 'MACD Histogram', 'MACD Signal Line', 'Moving Average Convergence Divergence'],
      description: 'Trend-following momentum indicator computing the spread between a fast and slow exponential moving average (typically 12 and 26 periods) plus a 9-period signal line and histogram.',
      genus: 'Dual-EMA Trend-Momentum Oscillator',
      differentia: 'plots the difference between fast and slow exponential moving averages against its own smoothed signal line so histogram expansion or contraction tracks shifting trend momentum with lag',
      canonical: 'MACD measures the gap between a fast and slow exponential moving average alongside a signal line and histogram to visualize accelerating or fading trend momentum.',
      invariants: ['Because MACD is derived from moving averages of past closes, crossovers lag price turns and whipsaw during flat sideways ranges.'],
    },
    edges: [{
      dst: 'moving_average_crossover_regime',
      relation: 'REFINES',
      rationale: 'MACD measures the continuous spread and rate of change between two moving averages rather than only discrete crossover points.',
    }],
  },
  {
    match: /\b(?:bollinger|bb\s*squeeze|volatility\s*bands?)\b/i,
    concept: {
      key: 'bollinger_bands_volatility_envelope',
      name: 'Bollinger Bands Volatility Envelope',
      aliases: ['Bollinger Bands', 'BB Squeeze', 'Upper Lower Volatility Band'],
      description: 'Statistical price envelope plotting an N-period simple moving average flanked by upper and lower bands set K standard deviations away to visualize expanding or contracting realized volatility.',
      genus: 'Standard-Deviation Volatility Envelope Indicator',
      differentia: 'wraps symmetric standard-deviation bands around a central moving average so band width widens during high volatility and contracts during low-volatility squeezes',
      canonical: 'Bollinger Bands plot a central moving average with upper and lower standard-deviation bands that expand as volatility rises and tighten during quiet consolidations.',
      invariants: ['Price touching an upper or lower Bollinger Band measures statistical dispersion relative to recent history, not a guaranteed reversal signal.'],
    },
    edges: [{
      dst: 'simple_moving_average_sma',
      relation: 'REFINES',
      rationale: 'Bollinger Bands add dynamic standard-deviation volatility envelopes directly around a central Simple Moving Average.',
    }],
  },
  {
    match: /\b(?:atr|average\s+true\s+range)\b/i,
    concept: {
      key: 'average_true_range_atr',
      name: 'Average True Range (ATR)',
      aliases: ['ATR', 'Average True Range', 'True Range Volatility'],
      description: 'Non-directional realized volatility metric averaging the greatest of high-minus-low, high-minus-prior-close, or low-minus-prior-close over N bars including overnight gaps.',
      genus: 'Gap-Adjusted Realized Volatility Metric',
      differentia: 'incorporates overnight price gaps alongside intraday high-low range into a rolling average dollar move, measuring volatility magnitude without indicating direction',
      canonical: 'Average True Range (ATR) quantifies average bar-to-bar price movement including overnight gaps, helping traders scale stop distances to normal noise without predicting direction.',
      invariants: ['ATR measures only volatility magnitude, never bullish or bearish direction; higher ATR implies wider typical swings and smaller share size for a fixed dollar risk budget.'],
    },
    edges: [{
      dst: 'position_sizing_risk',
      relation: 'INFLUENCES',
      rationale: 'Wider realized ATR volatility implies wider noise-adjusted stop distances, which proportionally reduces share count under a fixed risk budget.',
    }],
  },
  {
    match: /\b(?:fibonacci|fib\s+retracement)\b/i,
    concept: {
      key: 'fibonacci_retracement_levels',
      name: 'Fibonacci Retracement Levels',
      aliases: ['Fibonacci', 'Fib Retracement', '38.2 50 61.8 Retracement'],
      description: 'Horizontal reference ratios (commonly 38.2%, 50%, and 61.8%) drawn between a prior swing high and swing low to map proportional pullback depths on a price chart.',
      genus: 'Proportional Swing-Pullback Reference Grid',
      differentia: 'subdivides a prior directional price swing into fixed fractional pullback ratios used as visual reference zones rather than physical barriers',
      canonical: 'Fibonacci Retracement Levels divide a prior price swing into proportional pullback percentages (such as 38.2%, 50%, and 61.8%) to frame potential support or resistance reference zones.',
      invariants: ['Retracement ratios have no intrinsic causal force; their utility depends entirely on broader market liquidity and strict pre-defined invalidation risk controls.'],
    },
    edges: [{
      dst: 'support_resistance_invalidation_levels',
      relation: 'RELATES_TO',
      rationale: 'Fibonacci retracement ratios are commonly overlaid alongside historical support and resistance zones to frame pullback depth.',
    }],
  },
  {
    match: /\b(?:gex|gamma\s+exposure|dealer\s+gamma)\b/i,
    concept: {
      key: 'dealer_gamma_exposure_gex',
      name: 'Dealer Gamma Exposure (GEX)',
      aliases: ['GEX', 'Gamma Exposure', 'Dealer Gamma', 'Positive Negative Gamma'],
      description: 'Aggregate estimate of options market-makers\' delta-hedging sensitivity across strikes, illustrating how dealer hedging flows can dampen volatility in positive-gamma regimes or amplify swings in negative-gamma regimes.',
      genus: 'Options Market-Microstructure Hedging Flow Metric',
      differentia: 'aggregates open-interest gamma across strikes under assumed dealer positioning to distinguish volatility-suppressing mean-reversion flows from volatility-amplifying trend flows',
      canonical: 'Dealer Gamma Exposure (GEX) estimates how options market-makers hedge delta as spot price moves, where positive gamma tends to dampen intraday swings and negative gamma tends to amplify them.',
      invariants: ['Public GEX estimates rely on imperfect assumptions about whether open interest is dealer-long or dealer-short and can shift rapidly near option expirations.'],
    },
    edges: [{
      dst: 'delta_gamma_sensitivity',
      relation: 'REFINES',
      rationale: 'Dealer Gamma Exposure aggregates single-contract gamma sensitivity across the entire option chain to study market-wide hedging flows.',
    }],
  },
];

async function refreshLiveTboxGraph() {
  try {
    const resp = await fetch('/api/tutor/graph');
    if (!resp.ok) return;
    const g = await resp.json();
    if (!g || !Array.isArray(g.concepts)) return;
    liveTboxGraph = g;
    const metaEl = document.getElementById('tutorGraphMeta');
    const c = g.counts || {};
    if (metaEl) {
      metaEl.textContent = `${c.packs || 5} Packs · ${c.concepts || g.concepts.length} Concepts · ${c.formulas || 18} Formulas · ${c.edges || 0} Edges (L3_GOLD TBox)`;
    }
    const btnInspect = document.getElementById('btnInspectTboxGraph');
    if (btnInspect) btnInspect.textContent = `🗺️ Graph (${c.concepts || g.concepts.length})`;
  } catch { /* non-fatal */ }
}

function analyzeVisibleCandlesSlice(candles, sma20, sma50, startIdx, endIdx) {
  if (!Array.isArray(candles) || !candles.length) {
    return { aboxFacts: ['No candlestick bars loaded yet'], conceptTopics: [] };
  }
  const s = Math.max(0, startIdx);
  const e = Math.min(candles.length - 1, endIdx);
  const slice = candles.slice(s, e + 1);
  if (!slice.length) return { aboxFacts: [], conceptTopics: [] };

  const last = slice[slice.length - 1];
  const prev = slice.length > 1 ? slice[slice.length - 2] : null;
  const hi = Math.max(...slice.map((b) => b.h));
  const lo = Math.min(...slice.map((b) => b.l));
  const avgVol = slice.reduce((acc, b) => acc + (b.v || 0), 0) / Math.max(1, slice.length);
  const lastSma20 = sma20[e];
  const lastSma50 = sma50[e];

  const aboxFacts = [
    `${candleData?.symbol || 'SYM'} (${candleData?.range?.toUpperCase() || '3M'}, ${slice.length} bars: ${slice[0].date} → ${last.date})`,
    `Latest Bar: O $${last.o.toFixed(2)} · H $${last.h.toFixed(2)} · L $${last.l.toFixed(2)} · C $${last.c.toFixed(2)} · Range $${lo.toFixed(2)}–$${hi.toFixed(2)}`,
  ];

  const conceptTopics = [
    { label: 'OHLC Candle Anatomy', query: 'What is OHLC Candlestick Bar Anatomy?' },
  ];

  // Detect real candlestick morphology on the latest visible bar
  const fullRange = Math.max(0.0001, last.h - last.l);
  const body = Math.abs(last.c - last.o);
  const bodyRatio = body / fullRange;
  const upperWick = last.h - Math.max(last.o, last.c);
  const lowerWick = Math.min(last.o, last.c) - last.l;
  const shapes = [];
  if (bodyRatio <= 0.14) shapes.push('Doji (indecision)');
  else if (lowerWick >= body * 1.9 && upperWick <= fullRange * 0.25) shapes.push('Hammer / Long Lower Wick');
  else if (upperWick >= body * 1.9 && lowerWick <= fullRange * 0.25) shapes.push('Shooting Star / Long Upper Wick');
  if (prev) {
    const prevBear = prev.c < prev.o;
    const prevBull = prev.c > prev.o;
    if (prevBear && last.c > last.o && last.c >= prev.o && last.o <= prev.c) shapes.push('Bullish Engulfing');
    if (prevBull && last.c < last.o && last.o >= prev.c && last.c <= prev.o) shapes.push('Bearish Engulfing');
  }
  if (shapes.length) {
    aboxFacts.push(`Visible Bar Shape: ${shapes.join(', ')}`);
    conceptTopics.push({ label: shapes[0], query: 'What are Candlestick Indecision and Reversal Patterns (Doji, Hammer, Engulfing)?' });
  } else {
    conceptTopics.push({ label: 'Candle Patterns', query: 'What are Candlestick Indecision and Reversal Patterns?' });
  }

  if (lastSma20 != null) {
    const rel20 = last.c >= lastSma20 ? 'above' : 'below';
    aboxFacts.push(`Price is ${rel20} SMA 20 ($${lastSma20.toFixed(2)})${lastSma50 != null ? ` & ${last.c >= lastSma50 ? 'above' : 'below'} SMA 50 ($${lastSma50.toFixed(2)})` : ''}`);
    conceptTopics.push({ label: 'SMA 20 & SMA 50', query: 'Explain Simple Moving Averages (SMA 20 and SMA 50)' });
    if (lastSma50 != null) {
      conceptTopics.push({ label: 'SMA Crossovers', query: 'What are Moving Average Crossover Regimes?' });
    }
  }
  if (avgVol > 0 && last.v > avgVol * 1.45) {
    aboxFacts.push(`Volume Spike: ${formatCompactVol(last.v)} (${(last.v / avgVol).toFixed(1)}× slice avg)`);
  }
  if (candleOverlays.volume) {
    conceptTopics.push({ label: 'Volume Confirmation', query: 'What is Volume Histogram Confirmation and Climax Spikes?' });
  }
  const lastAtr = candleAtr14[e];
  const lastRsi = candleRsi14[e];
  const lastVw = candleVwap[e];
  if (lastAtr != null || lastRsi != null) {
    const partsTxt = [];
    if (lastAtr != null) partsTxt.push(`ATR(14) $${lastAtr.toFixed(2)}`);
    if (lastRsi != null) partsTxt.push(`RSI(14) ${lastRsi.toFixed(1)}`);
    if (candleOverlays.vwap && lastVw != null) partsTxt.push(`VWAP $${lastVw.toFixed(2)}`);
    aboxFacts.push(`Measurements: ${partsTxt.join(' · ')}`);
    if (lastAtr != null) conceptTopics.push({ label: `ATR(14) $${lastAtr.toFixed(2)}`, query: 'What is Average True Range (ATR)?' });
    if (lastRsi != null) conceptTopics.push({ label: `RSI(14) ${lastRsi.toFixed(1)}`, query: 'What is Relative Strength Index (RSI 14)?' });
  }
  if (candleOverlays.bb) {
    conceptTopics.push({ label: 'Bollinger Bands', query: 'What is Bollinger Bands & Bandwidth Squeeze?' });
  }
  if (candleOverlays.vwap) {
    conceptTopics.push({ label: 'VWAP Bands', query: 'What is VWAP Bands & Anchored VWAP (AVWAP)?' });
  }
  if (candleOverlays.levels && readPlanPriceLevels().length) {
    const lvStr = readPlanPriceLevels().map((l) => `${l.label} $${l.price.toFixed(2)}`).join(' · ');
    aboxFacts.push(`Plan Levels: ${lvStr}`);
    conceptTopics.push({ label: 'Risk/Reward Box', query: 'What is Visual Risk-to-Reward Box Geometry on a chart?' });
  }
  if (activeLowerPane !== 'none') {
    const lowOpt = LOWER_PANE_OPTIONS.find((o) => o.key === activeLowerPane);
    const lowTxt = formatLowerReadout(e);
    if (lowTxt) aboxFacts.push(`Sub-Pane: ${lowTxt}`);
    if (lowOpt?.q) conceptTopics.push({ label: lowOpt.label, query: lowOpt.q });
  }
  conceptTopics.push({ label: 'Support & Resistance', query: 'What are Support, Resistance and Price Invalidation Levels?' });
  return { aboxFacts, conceptTopics };
}

async function renderChartSvgToPngDataUrl(cropFracX1 = 0, cropFracX2 = 1) {
  const svg = document.getElementById('candleChartSvg');
  if (!svg) return '';
  const svgH = candleLayout?.H || 310;
  const clone = svg.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', '920');
  clone.setAttribute('height', String(svgH));
  // Remove hidden crosshair from exported snapshot
  const ch = clone.querySelector('#candleCrosshair');
  if (ch) ch.remove();
  const xml = new XMLSerializer().serializeToString(clone);
  const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const blobUrl = URL.createObjectURL(svgBlob);

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const f1 = Math.max(0, Math.min(0.95, cropFracX1));
        const f2 = Math.max(f1 + 0.05, Math.min(1, cropFracX2));
        const sx = Math.round(f1 * 920);
        const sw = Math.max(120, Math.round((f2 - f1) * 920));
        const headerH = 34;
        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = svgH + headerH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#09101d';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, canvas.width, headerH);
        ctx.fillStyle = '#7dd3fc';
        ctx.font = 'bold 13px ui-monospace, monospace';
        const sym = candleData?.symbol || document.getElementById('f_symbol')?.value || 'AAPL';
        const px = candleData?.regularMarketPrice ? `$${Number(candleData.regularMarketPrice).toFixed(2)}` : '';
        ctx.fillText(`NEEV TRADE LAB · ${sym} ${px} · ${(candleRange || '3mo').toUpperCase()} SNAPSHOT`, 10, 22);
        ctx.drawImage(img, sx, 0, sw, svgH, 0, headerH, sw, svgH);
        URL.revokeObjectURL(blobUrl);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        URL.revokeObjectURL(blobUrl);
        resolve('');
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(blobUrl);
      resolve('');
    };
    img.src = blobUrl;
  });
}

function renderScreenCardSnapshotPng(title, lines) {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = Math.max(150, 56 + lines.length * 22);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(3, 3, canvas.width - 6, 34);
  ctx.fillStyle = '#7dd3fc';
  ctx.font = 'bold 13px ui-monospace, monospace';
  ctx.fillText(title.slice(0, 66), 12, 24);
  ctx.font = '12px ui-monospace, monospace';
  lines.slice(0, 12).forEach((line, i) => {
    ctx.fillStyle = i === 0 ? '#f8fafc' : '#cbd5e1';
    ctx.fillText(String(line).slice(0, 76), 12, 56 + i * 21);
  });
  return canvas.toDataURL('image/png');
}

function attachScreenshotContext({ title, dataUrl, aboxFacts, conceptTopics, isExternal = false }) {
  activeScreenshotCtx = {
    title,
    dataUrl,
    aboxFacts: aboxFacts || [],
    aboxLine: (aboxFacts || []).join(' | '),
    conceptTopics: conceptTopics || [],
    isExternal,
    capturedAt: new Date().toISOString(),
  };

  if (!tutorOpen) setTutorOpen(true);

  const tray = document.getElementById('tutorShotTray');
  const titleEl = document.getElementById('shotTitleLabel');
  const imgEl = document.getElementById('shotPreviewImg');
  const epRow = document.getElementById('shotEpistemicRow');
  const aboxEl = document.getElementById('shotAboxSummary');
  const chipsEl = document.getElementById('shotConceptChips');

  if (tray) tray.classList.add('active');
  if (titleEl) titleEl.textContent = title;
  if (imgEl && dataUrl) {
    imgEl.src = dataUrl;
    imgEl.onclick = () => {
      const w = window.open('', 'neev_shot_preview');
      if (w) {
        w.document.title = title;
        w.document.body.style.cssText = 'margin:0;background:#09101d;display:flex;align-items:center;justify-content:center;min-height:100vh;';
        w.document.body.innerHTML = `<img src="${dataUrl}" style="max-width:96vw;max-height:94vh;border:1px solid #334155;border-radius:8px;" />`;
      }
    };
  }
  if (epRow) {
    epRow.innerHTML = isExternal
      ? `<span class="ep-pill abox">📦 ABox Info: External Image (Transient)</span><span class="ep-pill gap">🌐 Open-World TBox Gap Check Active</span>`
      : `<span class="ep-pill abox">📦 ABox Info: Transient (NOT Stored in Adapter)</span><span class="ep-pill tbox">📘 Closed-World TBox Query</span>`;
  }
  if (aboxEl) {
    aboxEl.innerHTML = (aboxFacts || []).map((f) => `• ${escHtml(f)}`).join('<br/>');
  }
  if (chipsEl) {
    chipsEl.innerHTML = (conceptTopics || []).map((t) =>
      `<button type="button" class="tutor-chip" data-explain="${escHtml(t.query)}">${escHtml(t.label)}</button>`
    ).join('');
  }

  const adminSt = document.getElementById('adminTboxStatus');
  if (adminSt) {
    const totalC = liveTboxGraph?.counts?.concepts || 49;
    adminSt.innerHTML = isExternal
      ? `<b>🌐 Open-World External Screenshot:</b> Ask about any indicator or term you see (e.g. <i>"What is RSI?"</i>, <i>"Bollinger Bands"</i>, <i>"MACD"</i>, <i>"ATR"</i>). If it is outside our ${totalC}-concept Closed World, I will propose a <b>Universal TBox Concept</b> for your Admin approval.`
      : `<b>✅ Closed-World Query (ABox → TBox):</b> All UI elements in this in-app screenshot map to the Adapter's ${totalC}-concept TBox. Ephemeral prices/dates stay transient in ABox only — <b>zero writes to Adapter Knowledge Graph</b>.`;
  }
  const inputEl = document.getElementById('tutorInput');
  if (inputEl) {
    inputEl.placeholder = isExternal
      ? 'Ask about any indicator or term in your external screenshot...'
      : 'Ask about this screenshot (e.g. "What do these wicks & SMA 20 mean?")...';
    inputEl.focus();
  }
}

function clearScreenshotContext() {
  activeScreenshotCtx = null;
  const tray = document.getElementById('tutorShotTray');
  if (tray) tray.classList.remove('active');
}

async function snapChartToGuide() {
  if (!candleData?.candles?.length) {
    toast('Candlestick chart is still loading...');
    return;
  }
  const dataUrl = await renderChartSvgToPngDataUrl(0, 1);
  const analysis = analyzeVisibleCandlesSlice(
    candleData.candles,
    candleSma20,
    candleSma50,
    0,
    candleData.candles.length - 1,
  );
  attachScreenshotContext({
    title: `📸 ${candleData.symbol} (${candleRange.toUpperCase()}) Candlestick Snapshot`,
    dataUrl,
    aboxFacts: analysis.aboxFacts,
    conceptTopics: analysis.conceptTopics,
    isExternal: false,
  });
  toast(`Captured ${candleData.symbol} candlestick chart into Online Trading Guide.`);
}

function startScreenSnipMode() {
  const overlay = document.getElementById('snipOverlay');
  const boxEl = document.getElementById('snipSelectionBox');
  if (!overlay || !boxEl) return;

  overlay.classList.add('active');
  boxEl.style.display = 'none';
  let startX = 0;
  let startY = 0;
  let dragging = false;

  const cleanup = () => {
    overlay.classList.remove('active');
    boxEl.style.display = 'none';
    overlay.onmousedown = null;
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('keydown', onKey);
  };

  const onKey = (ev) => { if (ev.key === 'Escape') cleanup(); };
  const onMove = (ev) => {
    if (!dragging) return;
    const x = Math.min(startX, ev.clientX);
    const y = Math.min(startY, ev.clientY);
    const w = Math.abs(ev.clientX - startX);
    const h = Math.abs(ev.clientY - startY);
    boxEl.style.display = 'block';
    boxEl.style.left = `${x}px`;
    boxEl.style.top = `${y}px`;
    boxEl.style.width = `${w}px`;
    boxEl.style.height = `${h}px`;
  };

  const onUp = async (ev) => {
    if (!dragging) return;
    dragging = false;
    const selRect = {
      left: Math.min(startX, ev.clientX),
      top: Math.min(startY, ev.clientY),
      right: Math.max(startX, ev.clientX),
      bottom: Math.max(startY, ev.clientY),
    };
    const w = selRect.right - selRect.left;
    const h = selRect.bottom - selRect.top;
    cleanup();
    if (w < 18 || h < 18) return;

    const intersects = (r1, r2) => !(r2.left > r1.right || r2.right < r1.left || r2.top > r1.bottom || r2.bottom < r1.top);
    const svgEl = document.getElementById('candleChartSvg');
    const svgRect = svgEl?.getBoundingClientRect();

    // Case 1: Snipped inside or overlapping the Candlestick Chart
    if (svgRect && svgRect.width > 0 && intersects(selRect, svgRect) && candleData?.candles?.length) {
      const f1 = Math.max(0, Math.min(0.95, (selRect.left - svgRect.left) / svgRect.width));
      const f2 = Math.max(f1 + 0.05, Math.min(1, (selRect.right - svgRect.left) / svgRect.width));
      const n = candleData.candles.length;
      const startIdx = Math.max(0, Math.min(n - 1, Math.floor(f1 * n)));
      const endIdx = Math.max(startIdx, Math.min(n - 1, Math.ceil(f2 * n) - 1));
      const dataUrl = await renderChartSvgToPngDataUrl(f1, f2);
      const analysis = analyzeVisibleCandlesSlice(candleData.candles, candleSma20, candleSma50, startIdx, endIdx);
      attachScreenshotContext({
        title: `✂️ Snipped ${candleData.symbol} Candles (${endIdx - startIdx + 1} bars)`,
        dataUrl,
        aboxFacts: analysis.aboxFacts,
        conceptTopics: analysis.conceptTopics,
        isExternal: false,
      });
      toast(`Snipped ${endIdx - startIdx + 1} candles on ${candleData.symbol} into Trading Guide.`);
      return;
    }

    // Case 2: Snipped over Trade Plan, Pre-Trade Verdict, Blotter, Review Matrix, or Rules
    const snap = getActiveScreenSnapshot();
    const collectedTopics = [];
    const seenQ = new Set();
    const textLines = [`Screen: ${snap.sym} · ${snap.meta.label} · ${snap.mode}`];
    document.querySelectorAll('main [data-explain]').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && intersects(selRect, r)) {
        const q = el.getAttribute('data-explain');
        if (q && !seenQ.has(q)) {
          seenQ.add(q);
          const lbl = el.closest('label, .card, .quad, .chip, h2')?.textContent?.replace(/\?/g, '').trim().slice(0, 32) || q.slice(0, 28);
          collectedTopics.push({ label: lbl, query: q });
        }
      }
    });
    document.querySelectorAll('main .metric-box, main .verdict-banner, main .quad, main .callout, main label.field').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && intersects(selRect, r) && textLines.length < 10) {
        const txt = el.textContent.replace(/\s+/g, ' ').trim();
        if (txt) textLines.push(txt.slice(0, 74));
      }
    });
    if (!collectedTopics.length) {
      collectedTopics.push({ label: snap.meta.label, query: snap.meta.query });
      collectedTopics.push({ label: 'Pre-Trade Check', query: 'What is Pre-Trade Plan Completeness Check?' });
    }
    const dataUrl = renderScreenCardSnapshotPng(`✂️ SNIPPED REGION · ${snap.sym} · ${snap.tabId.toUpperCase()}`, textLines);
    attachScreenshotContext({
      title: `✂️ Snipped Screen Region (${snap.sym})`,
      dataUrl,
      aboxFacts: textLines.slice(0, 5),
      conceptTopics: collectedTopics.slice(0, 6),
      isExternal: false,
    });
    toast('Snipped trading screen region into Online Trading Guide.');
  };

  overlay.onmousedown = (ev) => {
    dragging = true;
    startX = ev.clientX;
    startY = ev.clientY;
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('keydown', onKey);
}

function handleExternalScreenshotFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    attachScreenshotContext({
      title: `📋 External Broker Screenshot (${file.name || 'Pasted Image'})`,
      dataUrl,
      aboxFacts: [
        'External broker/chart image pasted or uploaded (Open-World input).',
        'Ask about any indicator, metric, or term visible in this image (e.g., RSI, MACD, Bollinger Bands, ATR, GEX, Fibonacci).',
      ],
      conceptTopics: [
        { label: 'What is RSI?', query: 'What is Relative Strength Index (RSI)?' },
        { label: 'What is MACD?', query: 'What is MACD (Moving Average Convergence Divergence)?' },
        { label: 'Bollinger Bands?', query: 'What are Bollinger Bands?' },
        { label: 'What is ATR?', query: 'What is Average True Range (ATR)?' },
        { label: 'Candlestick Anatomy', query: 'What is OHLC Candlestick Bar Anatomy?' },
      ],
      isExternal: true,
    });
    toast('Attached external screenshot! Ask about any term in it to check Closed-World vs. New TBox Knowledge.');
  };
  reader.readAsDataURL(file);
}

function isConceptInLiveTbox(key, name) {
  if (!liveTboxGraph || !Array.isArray(liveTboxGraph.concepts)) return false;
  const kLow = String(key || '').toLowerCase();
  const nLow = String(name || '').toLowerCase();
  return liveTboxGraph.concepts.some((c) =>
    String(c.key || '').toLowerCase() === kLow ||
    String(c.name || '').toLowerCase() === nLow
  );
}

function renderAdminTboxProposalForm(prefill = null, reasonNote = '') {
  const host = document.getElementById('adminTboxProposalHost');
  if (!host) return;
  const c = prefill?.concept || {};
  const e = prefill?.edges?.[0] || {};
  const existingKeys = (liveTboxGraph?.concepts || []).map((x) => x.key).sort();
  const dstOptions = existingKeys.map((k) => `<option value="${escHtml(k)}" ${k === e.dst ? 'selected' : ''}>${escHtml(k)}</option>`).join('');

  host.innerHTML = `
    <div style="margin-top:6px;padding-top:7px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:5px;">
      ${reasonNote ? `<div style="color:#ddd6fe;font-weight:700;font-size:11px;">✨ ${escHtml(reasonNote)}</div>` : ''}
      <div class="muted" style="font-size:10.5px;">Admin Review: Verify this is timeless <b>Universal Knowledge (TBox)</b> — NO live ticker quotes, dates, or buy/sell advice.</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;">
        <input id="tbox_key" placeholder="snake_case_key" value="${escHtml(c.key || '')}" />
        <input id="tbox_name" placeholder="Universal Concept Name" value="${escHtml(c.name || '')}" />
      </div>
      <input id="tbox_aliases" placeholder="Aliases (comma-separated)" value="${escHtml((c.aliases || []).join(', '))}" />
      <input id="tbox_genus" placeholder="Genus (category, e.g. Volatility Envelope Indicator)" value="${escHtml(c.genus || '')}" />
      <textarea id="tbox_differentia" rows="2" placeholder="Differentia (what distinguishes this concept)">${escHtml(c.differentia || '')}</textarea>
      <textarea id="tbox_canonical" rows="2" placeholder="Canonical universal definition (timeless, Understanding Only)">${escHtml(c.canonical || '')}</textarea>
      <input id="tbox_invariant" placeholder="Universal Invariant / Boundary condition" value="${escHtml((c.invariants || [])[0] || '')}" />
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;">
        <select id="tbox_edge_rel">
          <option value="REFINES" ${e.relation === 'REFINES' ? 'selected' : ''}>REFINES</option>
          <option value="CONTRASTS_WITH" ${e.relation === 'CONTRASTS_WITH' ? 'selected' : ''}>CONTRASTS_WITH</option>
          <option value="RELATES_TO" ${e.relation === 'RELATES_TO' ? 'selected' : ''}>RELATES_TO</option>
          <option value="INFLUENCES" ${e.relation === 'INFLUENCES' ? 'selected' : ''}>INFLUENCES</option>
          <option value="PREREQUISITE_OF" ${e.relation === 'PREREQUISITE_OF' ? 'selected' : ''}>PREREQUISITE_OF</option>
        </select>
        <select id="tbox_edge_dst">
          <option value="">(Optional link to existing TBox node)</option>
          ${dstOptions}
        </select>
      </div>
      <input id="tbox_edge_rat" placeholder="Edge rationale (how it links conceptually)" value="${escHtml(e.rationale || '')}" />
      <div style="display:flex;gap:6px;margin-top:2px;">
        <button type="button" id="btnSubmitTboxIngest" class="btn sm good" style="flex:1;">✓ Approve &amp; Persist TBox Knowledge</button>
        <button type="button" id="btnCancelTboxForm" class="btn sm">Cancel</button>
      </div>
      <div id="tboxIngestResult"></div>
    </div>
  `;

  document.getElementById('btnCancelTboxForm')?.addEventListener('click', () => {
    adminTboxFormVisible = false;
    host.innerHTML = '';
  });

  document.getElementById('btnSubmitTboxIngest')?.addEventListener('click', async () => {
    const resBox = document.getElementById('tboxIngestResult');
    const key = document.getElementById('tbox_key')?.value.trim() || '';
    const name = document.getElementById('tbox_name')?.value.trim() || '';
    const aliases = (document.getElementById('tbox_aliases')?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
    const genus = document.getElementById('tbox_genus')?.value.trim() || '';
    const differentia = document.getElementById('tbox_differentia')?.value.trim() || '';
    const canonical = document.getElementById('tbox_canonical')?.value.trim() || '';
    const inv = document.getElementById('tbox_invariant')?.value.trim() || '';
    const edgeDst = document.getElementById('tbox_edge_dst')?.value.trim() || '';
    const edgeRel = document.getElementById('tbox_edge_rel')?.value.trim() || 'RELATES_TO';
    const edgeRat = document.getElementById('tbox_edge_rat')?.value.trim() || '';

    const edges = edgeDst ? [{ src: key, dst: edgeDst, relation: edgeRel, rationale: edgeRat || `${name} connects conceptually to ${edgeDst}.` }] : [];
    if (resBox) resBox.innerHTML = `<div class="muted">Validating Knowledge (TBox) vs. Info (ABox) + Spec v6.8 Guard...</div>`;

    try {
      const resp = await fetch('/api/tutor/graph/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          concept: {
            key,
            name,
            aliases,
            description: canonical || differentia,
            genus,
            differentia,
            canonical,
            invariants: inv ? [inv] : [],
          },
          edges,
        }),
      });
      const out = await resp.json();
      if (resp.ok && out.persisted) {
        await refreshLiveTboxGraph();
        if (resBox) {
          resBox.innerHTML = `
            <div class="callout" style="border-left-color:#22c55e;margin-top:4px;font-size:11px;">
              <b>✅ Persisted to Adapter TBox Knowledge Graph!</b><br/>
              Node <code>${escHtml(out.key)}</code> is now live (${out.graph_counts?.concepts || ''} concepts, ${out.graph_counts?.edges || ''} edges).
              <div style="margin-top:6px;display:flex;gap:6px;">
                <button type="button" class="btn sm primary" id="btnAskNewTboxNow">Ask About "${escHtml(out.name)}" Now</button>
              </div>
            </div>
          `;
          document.getElementById('btnAskNewTboxNow')?.addEventListener('click', () => {
            askTradingTutor(`What is ${out.name}?`, { openSidebar: true });
          });
        }
        toast(`Persisted universal TBox concept "${out.name}" to Adapter Knowledge Graph!`);
      } else {
        const reasons = Array.isArray(out.rejection_reasons) ? out.rejection_reasons : [out.error || `HTTP ${resp.status}`];
        const clsTag = out.epistemic_class === 'ABOX_INFORMATION'
          ? '🚫 REJECTED — Ephemeral ABox Information (NOT Universal Knowledge!)'
          : (out.anti_directive_safe === false ? '🛡️ REJECTED — Violates Understanding-Only Anti-Directive Firewall' : '⚠️ Validation Failed');
        if (resBox) {
          resBox.innerHTML = `
            <div class="callout bad" style="margin-top:4px;font-size:11px;">
              <b>${escHtml(clsTag)}</b>
              <ul style="margin:4px 0 0 16px;padding:0;">${reasons.map((r) => `<li>${escHtml(r)}</li>`).join('')}</ul>
            </div>
          `;
        }
      }
    } catch (err) {
      if (resBox) resBox.innerHTML = `<div class="callout bad">${escHtml(err?.message || err)}</div>`;
    }
  });
}

function evaluateOutOfWorldTboxGap(query, story) {
  const adminSt = document.getElementById('adminTboxStatus');
  const host = document.getElementById('adminTboxProposalHost');
  const q = String(query || '').trim();
  const totalC = liveTboxGraph?.counts?.concepts || 49;

  // Check if the query mentions a known Open-World universal trading concept NOT yet in live TBox
  for (const tpl of OPEN_WORLD_TBOX_TEMPLATES) {
    if (tpl.match.test(q) && !isConceptInLiveTbox(tpl.concept.key, tpl.concept.name)) {
      if (adminSt) {
        adminSt.innerHTML = `<b style="color:#ddd6fe;">✨ Out-of-World TBox Gap Detected:</b> <code>${escHtml(tpl.concept.name)}</code> is NOT yet in the Adapter's ${totalC}-concept Closed World. Review the Universal TBox proposal below before persisting.`;
      }
      adminTboxFormVisible = true;
      renderAdminTboxProposalForm(tpl, `NEW Universal Knowledge (TBox) spotted outside Closed World: ${tpl.concept.name}`);
      return;
    }
  }

  // Otherwise confirm Closed-World TBox hit (zero TBox writes!)
  if (adminSt && !adminTboxFormVisible) {
    const matchedTitle = story?.title || 'Closed-World TBox Concept';
    adminSt.innerHTML = `<b>✅ Closed-World Query (ABox → TBox):</b> Answered from existing TBox (<i>${escHtml(matchedTitle)}</i> · ${totalC} concepts). Ephemeral screen info stays transient — <b>nothing written to Adapter Knowledge Graph</b>.`;
  }
  if (host && !adminTboxFormVisible) host.innerHTML = '';
}

function toggleTboxGraphViewer() {
  const viewer = document.getElementById('adminTboxGraphViewer');
  if (!viewer) return;
  const open = viewer.style.display !== 'none';
  if (open) {
    viewer.style.display = 'none';
    return;
  }
  viewer.style.display = 'block';
  if (!liveTboxGraph || !Array.isArray(liveTboxGraph.concepts)) {
    viewer.innerHTML = `<div class="muted">Loading live Adapter TBox Knowledge Graph...</div>`;
    refreshLiveTboxGraph().then(() => { if (viewer.style.display !== 'none') renderTboxGraphViewerHtml(viewer); });
    return;
  }
  renderTboxGraphViewerHtml(viewer);
}

function renderTboxGraphViewerHtml(viewer) {
  const concepts = liveTboxGraph?.concepts || [];
  const edges = liveTboxGraph?.edges || [];
  const adminNodes = concepts.filter((c) => c.source_kind === 'admin_tbox_ingested');
  const packNodes = concepts.filter((c) => c.source_kind !== 'admin_tbox_ingested');
  viewer.innerHTML = `
    <div style="font-weight:700;color:#86efac;margin-bottom:4px;">📘 Live TBox Knowledge Graph (${concepts.length} Concepts · ${edges.length} Edges · 0 Ephemeral ABox Rows)</div>
    ${adminNodes.length ? `<div style="margin-bottom:6px;"><b style="color:#ddd6fe;">Admin-Persisted TBox (${adminNodes.length}):</b> ${adminNodes.map((c) => `<button type="button" class="tutor-chip" style="margin:2px;" data-explain="What is ${escHtml(c.name)}?">${escHtml(c.name)}</button>`).join('')}</div>` : ''}
    <div class="muted" style="font-size:10.5px;margin-bottom:4px;"><b>L3_GOLD Pack Concepts (${packNodes.length}):</b></div>
    <div class="tutor-chips">
      ${packNodes.map((c) => `<button type="button" class="tutor-chip" data-explain="What is ${escHtml(c.name)}?">${escHtml(c.name)}</button>`).join('')}
    </div>
  `;
}

// Wire Screenshot & Admin TBox controls
document.getElementById('btnHeaderSnapChart')?.addEventListener('click', snapChartToGuide);
document.getElementById('btnChartSnapToGuide')?.addEventListener('click', snapChartToGuide);
document.getElementById('btnTutorSnapChart')?.addEventListener('click', snapChartToGuide);
document.getElementById('btnHeaderSnipScreen')?.addEventListener('click', startScreenSnipMode);
document.getElementById('btnTutorSnipArea')?.addEventListener('click', startScreenSnipMode);
document.getElementById('btnClearShot')?.addEventListener('click', clearScreenshotContext);
document.getElementById('btnInspectTboxGraph')?.addEventListener('click', toggleTboxGraphViewer);
document.getElementById('btnToggleAdminTboxForm')?.addEventListener('click', () => {
  adminTboxFormVisible = !adminTboxFormVisible;
  const host = document.getElementById('adminTboxProposalHost');
  if (adminTboxFormVisible) renderAdminTboxProposalForm(null, 'Propose New Universal Knowledge (TBox) for Adapter Graph');
  else if (host) host.innerHTML = '';
});
document.getElementById('btnTutorUploadShot')?.addEventListener('click', () => {
  document.getElementById('shotUploadInput')?.click();
});
document.getElementById('shotUploadInput')?.addEventListener('change', (ev) => {
  const f = ev.target?.files?.[0];
  if (f) handleExternalScreenshotFile(f);
  ev.target.value = '';
});
document.addEventListener('paste', (ev) => {
  const items = ev.clipboardData?.items || [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) {
        ev.preventDefault();
        handleExternalScreenshotFile(f);
        break;
      }
    }
  }
});

updateStrategyVisibility();
updateModeUI();
refreshScoreboard();
updateTutorScreenContext();
syncChartToolbarButtons();
renderInstrumentStudioBody();
loadCandlestickChart();
refreshLiveTboxGraph();
