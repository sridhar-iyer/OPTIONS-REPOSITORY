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
});
document.getElementById('f_symbol').addEventListener('input', updateTutorScreenContext);
document.getElementById('f_venue').addEventListener('change', evaluateGate);
document.getElementById('btnEvaluateGate').addEventListener('click', evaluateGate);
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
  evaluateGate();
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

updateStrategyVisibility();
updateModeUI();
refreshScoreboard();
updateTutorScreenContext();
