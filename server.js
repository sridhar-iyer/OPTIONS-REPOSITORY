import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SAMPLE_DIR = path.join(__dirname, 'sample_data');

const EQUITY_STRATEGIES = new Set(['long_stock', 'short_stock']);
const CREDIT_OPTION_STRATEGIES = new Set(['vertical_credit_spread', 'covered_call', 'iron_condor']);
const ALLOWED_ALPACA_PAPER_HOSTS = new Set(['paper-api.alpaca.markets', '127.0.0.1', 'localhost']);
const ALLOWED_VENUES = new Set(['paper_ledger', 'thinkorswim', 'ibkr', 'tastytrade', 'robinhood', 'alpaca_paper', 'generic']);

const DEFAULT_COMMITMENTS = [
  { key: 'max_risk_per_trade_2pct', title: 'Max 2% Risk Per Trade', description: 'Never risk more than 2.0% of account equity on any single equity or options trade.', active: true, threshold: 0.02 },
  { key: 'no_pre_event_iv_crush', title: 'No Pre-Event IV Crush Exposure', description: 'Never buy naked short-dated options into earnings or FOMC implied volatility crush.', active: true, threshold: null },
  { key: 'no_short_dte_pin_risk', title: 'No Expiration Pin / Assignment Risk', description: 'Never hold short option strikes into expiration afternoon pin risk.', active: true, threshold: null },
  { key: 'daily_max_loss_2r_killswitch', title: 'Daily -2.0R Drawdown Kill-Switch', description: 'Stand aside and revert to PAPER mode once realized daily loss reaches -2.0R.', active: true, threshold: -2.0 },
  { key: 'limit_orders_only_options', title: 'Limit Orders Only (No Uncollared Illiquid Market Orders)', description: 'Attach limit collars on all options and thin-book entries to cap execution slippage.', active: true, threshold: null },
  { key: 'written_falsification_required', title: 'Popperian Falsification Required', description: 'Lock an explicit pre-trade thesis and invalidation condition before submitting any order.', active: true, threshold: null },
];

function sha256Hex(obj, len = 16) {
  const canonical = JSON.stringify(obj, Object.keys(obj).sort());
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, len);
}

function roundTo(val, digits = 4) {
  const f = 10 ** digits;
  return Math.round(Number(val) * f) / f;
}

function optNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatOccSymbol(underlying, expiration, right, strike) {
  const sym = String(underlying || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const exp = String(expiration || '').trim().replace(/-/g, '');
  const yymmdd = exp.length === 8 ? exp.slice(2) : (exp.length === 6 ? exp : '000000');
  const cp = String(right || 'C').trim().toUpperCase().startsWith('P') ? 'P' : 'C';
  const k = String(Math.round(Number(strike) * 1000)).padStart(8, '0');
  return `${sym}${yymmdd}${cp}${k}`;
}

function computeRealizedPnl({ strategy, side, quantity, entryPrice, exitPrice }) {
  const isEq = EQUITY_STRATEGIES.has(strategy);
  const mult = isEq ? 1 : 100;
  if (isEq) {
    const diff = side === 'buy' ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    return roundTo(diff * quantity * mult, 2);
  }
  if (CREDIT_OPTION_STRATEGIES.has(strategy) || side === 'sell') {
    return roundTo((entryPrice - exitPrice) * quantity * mult, 2);
  }
  return roundTo((exitPrice - entryPrice) * quantity * mult, 2);
}

function buildSteelmanCounter(plan, metrics, activeDefeaters) {
  const sym = plan.symbol || 'this instrument';
  if (activeDefeaters.length > 0) {
    return `Strongest counter-case: active risk defeater(s) [${activeDefeaters.join(', ')}] override your directional thesis on ${sym}. Unless neutralized by a documented hedge, limit collar, or sufficient exit buffer, the asymmetric tail cost outweighs the setup.`;
  }
  if (plan.strategy === 'long_stock') {
    if (metrics.entry_price == null || metrics.stop_price == null) {
      return `Strongest counter-case: without an explicit entry and hard stop/invalidation price on ${sym}, your downside risk is unbounded (Kleene K3 INSUFFICIENT_FACTS). Define the exact price that falsifies this trade before sizing.`;
    }
    return `Strongest counter-case: if ${sym} gaps overnight below your $${metrics.stop_price} stop from $${metrics.entry_price}, actual slippage can exceed planned 1R risk—confirm no unpriced earnings or macro catalyst sits inside your holding window.`;
  }
  if (plan.strategy === 'short_stock') {
    return `Strongest counter-case: short equity carries theoretically uncapped upside squeeze risk on ${sym}; verify borrow stability, catalyst calendar, and strict stop-limit discipline.`;
  }
  if (plan.strategy === 'long_call' || plan.strategy === 'long_put') {
    return `Strongest counter-case: even if ${sym} drifts your way, negative theta and any post-catalyst IV contraction will erode extrinsic value unless spot clears $${metrics.breakeven} before decay accelerates.`;
  }
  if (plan.strategy === 'vertical_debit_spread') {
    return `Strongest counter-case: capping upside at the short strike limits windfalls while still exposing 100% of the paid debit if ${sym} stalls below breakeven through expiration.`;
  }
  if (plan.strategy === 'vertical_credit_spread' || plan.strategy === 'iron_condor') {
    return `Strongest counter-case: defined-risk credit structures earn small frequent gains ($${metrics.max_profit_dollars}) but absorb steep asymmetric drawdowns ($${metrics.max_loss_dollars}) on a single trend breakout or gap—confirm you can absorb a full max-loss event cleanly.`;
  }
  if (plan.strategy === 'covered_call') {
    return `Strongest counter-case: the short call caps upside above $${plan.strike} while leaving you exposed to full equity downside below breakeven ($${metrics.breakeven}) if ${sym} trends lower.`;
  }
  return `Strongest counter-case: define the exact observable price or volatility event that falsifies your thesis on ${sym} before entry.`;
}

function evaluateCommitments(plan, metrics, activeDefeaters, commitments, dailyRealizedR = 0) {
  const list = Array.isArray(commitments) && commitments.length ? commitments : DEFAULT_COMMITMENTS;
  const active = new Map(list.filter((c) => c && c.active !== false).map((c) => [c.key, c]));
  const defSet = new Set(activeDefeaters || []);
  const contradictions = [];

  if (active.has('max_risk_per_trade_2pct')) {
    const rule = active.get('max_risk_per_trade_2pct');
    const cap = Number(rule.threshold || 0.02);
    if (metrics.planned_risk_pct != null && Number(metrics.planned_risk_pct) > cap + 1e-6) {
      contradictions.push({
        commitmentKey: 'max_risk_per_trade_2pct',
        title: rule.title,
        reason: `Planned risk (${(Number(metrics.planned_risk_pct) * 100).toFixed(2)}%) contradicts your <= ${(cap * 100).toFixed(2)}% per-trade commitment.`,
        severity: 'HARD',
      });
    }
  }
  if (active.has('no_pre_event_iv_crush') && defSet.has('pre_event_iv_crush_exposure')) {
    contradictions.push({
      commitmentKey: 'no_pre_event_iv_crush',
      title: active.get('no_pre_event_iv_crush').title,
      reason: 'Active pre_event_iv_crush_exposure contradicts your commitment against pre-event IV crush.',
      severity: 'HARD',
    });
  }
  if (active.has('no_short_dte_pin_risk') && defSet.has('short_dte_pin_assignment_hazard')) {
    contradictions.push({
      commitmentKey: 'no_short_dte_pin_risk',
      title: active.get('no_short_dte_pin_risk').title,
      reason: 'Active short_dte_pin_assignment_hazard contradicts your commitment against expiration pin risk.',
      severity: 'HARD',
    });
  }
  if (active.has('daily_max_loss_2r_killswitch')) {
    const rule = active.get('daily_max_loss_2r_killswitch');
    const floorR = Number(rule.threshold ?? -2.0);
    if (Number(dailyRealizedR) <= floorR + 1e-9) {
      contradictions.push({
        commitmentKey: 'daily_max_loss_2r_killswitch',
        title: rule.title,
        reason: `Today's realized drawdown (${Number(dailyRealizedR).toFixed(2)}R) breached your ${floorR.toFixed(1)}R daily kill-switch. Stand aside or return to PAPER.`,
        severity: 'HARD',
      });
    }
  }
  if (active.has('limit_orders_only_options') && (defSet.has('uncollared_illiquid_market_order') || defSet.has('wide_illiquid_option_spread'))) {
    contradictions.push({
      commitmentKey: 'limit_orders_only_options',
      title: active.get('limit_orders_only_options').title,
      reason: 'Uncollared market order or wide illiquid spread contradicts your limit-collar execution commitment.',
      severity: 'HARD',
    });
  }
  if (active.has('written_falsification_required') && !plan.thesis) {
    contradictions.push({
      commitmentKey: 'written_falsification_required',
      title: active.get('written_falsification_required').title,
      reason: 'Missing written Popperian falsification / invalidation condition contradicts your pre-trade commitment.',
      severity: 'SOFT',
    });
  }
  return contradictions;
}

function evaluatePreTradePlan(raw) {
  const mode = String(raw.mode || 'PAPER').trim().toUpperCase() === 'LIVE' ? 'LIVE' : 'PAPER';
  const brokerVenueRaw = String(raw.broker_venue || raw.brokerVenue || (mode === 'LIVE' ? 'thinkorswim' : 'paper_ledger')).trim().toLowerCase();
  const brokerVenue = ALLOWED_VENUES.has(brokerVenueRaw) ? brokerVenueRaw : 'paper_ledger';
  const liveArmed = Boolean(raw.live_armed ?? raw.liveArmed ?? false);
  const symbol = String(raw.symbol || '').trim().toUpperCase().replace(/[^A-Z0-9.-]/g, '').slice(0, 16);
  const strategy = String(raw.strategy || 'long_stock').trim().toLowerCase();
  const assetType = EQUITY_STRATEGIES.has(strategy) ? 'equity' : 'option';
  const accountEquity = Number(raw.account_equity ?? raw.accountEquity ?? 0);
  const maxRiskPct = Number(raw.max_risk_pct ?? raw.maxRiskPct ?? 0.02);
  const entryPrice = optNum(raw.entry_price ?? raw.entryPrice);
  const stopPrice = optNum(raw.stop_price ?? raw.stopPrice);
  const targetPrice = optNum(raw.target_price ?? raw.targetPrice);
  const shares = optNum(raw.shares);
  const contractsIn = optNum(raw.contracts);
  const strike = optNum(raw.strike);
  const longStrike = optNum(raw.long_strike ?? raw.longStrike);
  const shortStrike = optNum(raw.short_strike ?? raw.shortStrike);
  const premium = optNum(raw.premium);
  let width = optNum(raw.width);
  const dte = optNum(raw.dte);
  const bid = optNum(raw.bid);
  const ask = optNum(raw.ask);
  const optionType = String(raw.option_type ?? raw.optionType ?? 'call').trim().toLowerCase();
  const expiration = String(raw.expiration || '2027-01-15').trim();
  const thesis = String(raw.thesis || '').trim().slice(0, 1000);
  const factors = (raw.factors && typeof raw.factors === 'object') ? raw.factors : {};
  const commitments = Array.isArray(raw.commitments) ? raw.commitments : DEFAULT_COMMITMENTS;
  const dailyRealizedR = Number(raw.daily_realized_r ?? raw.dailyRealizedR ?? 0);
  const planId = String(raw.plan_id || raw.planId || `plan_${crypto.randomBytes(6).toString('hex')}`);

  const plan = {
    planId, mode, brokerVenue, symbol, strategy, assetType, accountEquity, maxRiskPct,
    entryPrice, stopPrice, targetPrice, shares, contracts: contractsIn, strike, longStrike,
    shortStrike, optionType, expiration, dte, premium, width, bid, ask, thesis, factors,
    createdAt: new Date().toISOString(),
  };

  const missingFields = [];
  const metrics = {
    account_equity: roundTo(accountEquity, 2),
    max_risk_pct: roundTo(maxRiskPct, 4),
    max_risk_budget_dollars: roundTo(Math.max(0, accountEquity) * Math.max(0, maxRiskPct), 2),
  };

  if (!symbol) missingFields.push('symbol');
  if (!(accountEquity > 0)) missingFields.push('account_equity');
  if (!(maxRiskPct > 0)) missingFields.push('max_risk_pct');

  let spreadBps = null;
  if (bid !== null && ask !== null && ask >= bid && (bid + ask) > 0) {
    const mid = (bid + ask) / 2;
    spreadBps = roundTo(((ask - bid) / mid) * 10000, 2);
    metrics.bid_ask_spread_bps = spreadBps;
  }

  let plannedRiskDollars = null;

  if (assetType === 'equity') {
    if (!(entryPrice > 0)) missingFields.push('entry_price');
    if (!(stopPrice > 0)) missingFields.push('stop_price');
    if (!(targetPrice > 0)) missingFields.push('target_price');

    if (entryPrice > 0 && stopPrice > 0 && targetPrice > 0) {
      metrics.entry_price = roundTo(entryPrice, 4);
      metrics.stop_price = roundTo(stopPrice, 4);
      metrics.target_price = roundTo(targetPrice, 4);

      const stopDist = strategy === 'long_stock' ? (entryPrice - stopPrice) : (stopPrice - entryPrice);
      const rewardDist = strategy === 'long_stock' ? (targetPrice - entryPrice) : (entryPrice - targetPrice);
      if (stopDist <= 0) missingFields.push(strategy === 'long_stock' ? 'stop_price_below_entry' : 'stop_price_above_entry');
      if (rewardDist <= 0) missingFields.push(strategy === 'long_stock' ? 'target_price_above_entry' : 'target_price_below_entry');

      if (stopDist > 0) {
        const recMaxShares = Math.floor((accountEquity * maxRiskPct) / stopDist);
        const plannedShares = (shares && shares > 0) ? Math.floor(shares) : recMaxShares;
        plannedRiskDollars = roundTo(plannedShares * stopDist, 2);
        const notional = roundTo(plannedShares * entryPrice, 2);
        metrics.stop_distance = roundTo(stopDist, 4);
        metrics.recommended_max_shares = recMaxShares;
        metrics.planned_shares = plannedShares;
        metrics.notional_dollars = notional;
        metrics.account_leverage = accountEquity > 0 ? roundTo(notional / accountEquity, 3) : null;
      }
      if (stopDist > 0 && rewardDist > 0) metrics.reward_to_risk = roundTo(rewardDist / stopDist, 3);
    }
  } else {
    let contracts = (contractsIn && contractsIn > 0) ? Math.floor(contractsIn) : null;
    if (!contracts && strategy !== 'covered_call') missingFields.push('contracts');
    else if (!contracts && strategy === 'covered_call') {
      if (shares && shares >= 100) contracts = Math.floor(shares / 100);
      else missingFields.push('contracts_or_100_shares');
    }

    if (strategy === 'long_call' || strategy === 'long_put') {
      if (!(strike > 0)) missingFields.push('strike');
      if (!(premium > 0)) missingFields.push('premium');
      if (strike > 0 && premium > 0 && contracts) {
        const be = strategy === 'long_call' ? (strike + premium) : (strike - premium);
        plannedRiskDollars = roundTo(premium * contracts * 100, 2);
        metrics.contracts = contracts;
        metrics.breakeven = roundTo(be, 4);
        metrics.max_loss_dollars = plannedRiskDollars;
        metrics.max_profit_dollars = strategy === 'long_call' ? 'UNLIMITED' : roundTo(Math.max(0, be) * contracts * 100, 2);
      }
    } else if (strategy === 'vertical_debit_spread') {
      if (width === null && longStrike !== null && shortStrike !== null) width = Math.abs(shortStrike - longStrike);
      if (!(width > 0)) missingFields.push('width');
      if (!(premium > 0)) missingFields.push('premium');
      if (width > 0 && premium !== null && premium >= width) missingFields.push('debit_must_be_less_than_width');
      if (width > 0 && premium > 0 && premium < width && contracts) {
        plannedRiskDollars = roundTo(premium * contracts * 100, 2);
        metrics.contracts = contracts;
        metrics.width = roundTo(width, 4);
        metrics.max_loss_dollars = plannedRiskDollars;
        metrics.max_profit_dollars = roundTo((width - premium) * contracts * 100, 2);
        metrics.reward_to_risk = roundTo((width - premium) / premium, 3);
        if (strike > 0) metrics.breakeven = roundTo(optionType === 'put' ? (strike - premium) : (strike + premium), 4);
      }
    } else if (strategy === 'vertical_credit_spread' || strategy === 'iron_condor') {
      if (width === null && shortStrike !== null && longStrike !== null) width = Math.abs(shortStrike - longStrike);
      if (!(width > 0)) missingFields.push('width');
      if (!(premium > 0)) missingFields.push('premium');
      if (width > 0 && premium !== null && premium >= width) missingFields.push('credit_must_be_less_than_width');
      if (width > 0 && premium > 0 && premium < width && contracts) {
        plannedRiskDollars = roundTo((width - premium) * contracts * 100, 2);
        const maxProfit = roundTo(premium * contracts * 100, 2);
        metrics.contracts = contracts;
        metrics.width = roundTo(width, 4);
        metrics.max_loss_dollars = plannedRiskDollars;
        metrics.max_profit_dollars = maxProfit;
        metrics.reward_to_risk = plannedRiskDollars > 0 ? roundTo(maxProfit / plannedRiskDollars, 3) : null;
        if (strike > 0 && strategy === 'vertical_credit_spread') {
          metrics.breakeven = roundTo(optionType === 'put' ? (strike - premium) : (strike + premium), 4);
        }
      }
    } else if (strategy === 'covered_call') {
      if (!(entryPrice > 0)) missingFields.push('entry_price');
      if (!(strike > 0)) missingFields.push('strike');
      if (premium === null || premium < 0) missingFields.push('premium');
      if (entryPrice > 0 && strike > 0 && premium !== null && contracts) {
        const sh = (shares && shares >= 100) ? Math.floor(shares) : contracts * 100;
        const be = roundTo(entryPrice - premium, 4);
        if (stopPrice && stopPrice > 0 && stopPrice < be) plannedRiskDollars = roundTo((be - stopPrice) * sh, 2);
        else {
          plannedRiskDollars = roundTo(Math.max(0, be) * sh, 2);
          if (!stopPrice) missingFields.push('stop_price');
        }
        metrics.contracts = contracts;
        metrics.planned_shares = sh;
        metrics.static_yield_pct = roundTo((premium / entryPrice) * 100, 3);
        metrics.breakeven = be;
        metrics.max_profit_dollars = roundTo(((strike - entryPrice) + premium) * sh, 2);
        metrics.max_loss_dollars = plannedRiskDollars;
      }
    }
  }

  let riskPctActual = null;
  if (plannedRiskDollars !== null) {
    metrics.planned_risk_dollars = plannedRiskDollars;
    if (accountEquity > 0) {
      riskPctActual = roundTo(plannedRiskDollars / accountEquity, 4);
      metrics.planned_risk_pct = riskPctActual;
    }
  }

  const autoWideSpread = spreadBps !== null && spreadBps > 150;
  const limitCollar = factors.limit_collar_or_settled_cash !== undefined ? Boolean(factors.limit_collar_or_settled_cash) : true;
  const illiquidMkt = factors.uncollared_illiquid_market_order !== undefined ? Boolean(factors.uncollared_illiquid_market_order) : autoWideSpread;
  const pdtBreach = Boolean(factors.margin_pdt_breach_under_25k);

  let execVerdict = 'PERMITTED';
  const activeDefeaters = [];
  if (pdtBreach && !limitCollar) { execVerdict = 'PROHIBITED'; activeDefeaters.push('margin_pdt_breach_under_25k'); }
  else if (illiquidMkt && !limitCollar) { execVerdict = 'VIOLATION_LIKELY'; activeDefeaters.push('uncollared_illiquid_market_order'); }

  let warrant = 'Submitting an active trade is disciplined only when position risk stays capped within 2% equity, execution price is protected in thin books, and margin rules are respected.';
  let rebuttal = 'A trade with a good technical setup becomes imprudent if an uncollared market order hits an illiquid book or breaches the $25,000 margin PDT floor, unless a limit collar or settled cash account applies.';

  let optVerdict = 'PERMITTED';
  if (assetType === 'option') {
    warrant = 'Entering an options position is structurally sound when maximum risk is explicitly capped, contract bid-ask spreads are tight, and remaining time matches the thesis.';
    rebuttal = 'Buying inflated short-dated premium directly into earnings or FOMC, crossing a wide illiquid option spread, or holding short strikes into expiration pin risk defeats a directional view unless hedged with an exit buffer.';
    const autoPin = dte !== null && dte <= 1 && ['vertical_debit_spread', 'vertical_credit_spread', 'covered_call', 'iron_condor'].includes(strategy);
    const autoWideOpt = bid !== null && ask !== null && premium > 0 && ((ask - bid) / premium) > 0.05;
    const tightChain = factors.tight_liquid_option_chain !== undefined ? Boolean(factors.tight_liquid_option_chain) : !autoWideOpt;
    const dteBuffer = factors.sufficient_dte_exit_buffer !== undefined ? Boolean(factors.sufficient_dte_exit_buffer) : (dte === null || dte >= 14);
    const ivCrush = Boolean(factors.pre_event_iv_crush_exposure);
    const wideOpt = factors.wide_illiquid_option_spread !== undefined ? Boolean(factors.wide_illiquid_option_spread) : autoWideOpt;
    const pinRisk = factors.short_dte_pin_assignment_hazard !== undefined ? Boolean(factors.short_dte_pin_assignment_hazard) : autoPin;

    if (pinRisk && !dteBuffer) { optVerdict = 'PROHIBITED'; activeDefeaters.push('short_dte_pin_assignment_hazard'); }
    if (ivCrush && !dteBuffer) { if (optVerdict !== 'PROHIBITED') optVerdict = 'VIOLATION_LIKELY'; activeDefeaters.push('pre_event_iv_crush_exposure'); }
    if (wideOpt && !tightChain) { if (optVerdict !== 'PROHIBITED') optVerdict = 'VIOLATION_LIKELY'; activeDefeaters.push('wide_illiquid_option_spread'); }
  }

  const riskCapExceeded = riskPctActual !== null && riskPctActual > (maxRiskPct + 1e-6);
  if (riskCapExceeded) activeDefeaters.push('risk_cap_exceeded');

  // Lorenzen Personal Commitment Store Cross-Check
  const commitmentContradictions = evaluateCommitments(plan, metrics, activeDefeaters, commitments, dailyRealizedR);
  const hardCommitmentBlock = commitmentContradictions.some((c) => c.severity === 'HARD');

  const kleeneStatus = missingFields.length > 0 ? 'INSUFFICIENT_FACTS' : 'VERIFIED';
  let gateStatus = 'ALIGNED';
  if (kleeneStatus === 'INSUFFICIENT_FACTS' || riskCapExceeded || execVerdict === 'PROHIBITED' || optVerdict === 'PROHIBITED' || hardCommitmentBlock) {
    gateStatus = 'BLOCKED';
  } else if (execVerdict === 'VIOLATION_LIKELY' || optVerdict === 'VIOLATION_LIKELY' || !thesis || commitmentContradictions.length > 0) {
    gateStatus = 'CAUTION';
    if (!thesis) activeDefeaters.push('missing_written_thesis');
  }

  const occSymbol = assetType === 'option' && (strike || shortStrike || longStrike) > 0
    ? formatOccSymbol(symbol, expiration, (strategy.includes('put') || optionType === 'put') ? 'P' : 'C', strike || shortStrike || longStrike)
    : '';

  const falsificationPredicate = stopPrice != null
    ? `Falsified if ${symbol} breaches hard stop at $${stopPrice}.`
    : (metrics.breakeven != null
      ? `Falsified if ${symbol} fails to hold breakeven $${metrics.breakeven} or reaches max defined loss.`
      : (thesis || 'UNSPECIFIED'));

  const proofCore = { planId, mode, symbol, strategy, gateStatus, kleeneStatus, missingFields, metrics, activeDefeaters };
  const proofHash = sha256Hex(proofCore, 16);
  const clientOrderId = `neev_${mode.toLowerCase()}_${sha256Hex({ planId, symbol, strategy, mode }, 16)}`;
  const envelopeCore = {
    planId, clientOrderId, mode, brokerVenue, symbol, strategy,
    kleeneStatus, gateStatus, proofHash, falsificationPredicate,
    commitmentContradictions, liveArmed,
  };
  const envelopeHash = sha256Hex(envelopeCore, 24);

  const verdict = {
    planId,
    mode,
    brokerVenue,
    gateStatus,
    kleeneStatus,
    missingFields,
    computedMetrics: metrics,
    activeDefeaters,
    commitmentContradictions,
    occSymbol,
    steelmanCounter: buildSteelmanCounter(plan, metrics, activeDefeaters),
    toulminWarrant: warrant,
    toulminRebuttal: rebuttal,
    proofHash,
    proofEnvelope: {
      ...envelopeCore,
      envelopeHash,
      sealedAt: new Date().toISOString(),
    },
  };

  return { plan, verdict };
}

function evaluateAutopsy(trade, priorClosedTrades = [], postFactors = {}, notes = '') {
  const overridden = Boolean(trade.overridden);
  const overrides = {
    honored_pre_trade_stop_and_size: postFactors.honored_pre_trade_stop_and_size !== undefined ? Boolean(postFactors.honored_pre_trade_stop_and_size) : !overridden,
    documented_thesis_before_entry: postFactors.documented_thesis_before_entry !== undefined ? Boolean(postFactors.documented_thesis_before_entry) : Boolean(trade.planId),
    widened_stop_or_averaged_down: Boolean(postFactors.widened_stop_or_averaged_down),
    overrode_pre_trade_defeater: postFactors.overrode_pre_trade_defeater !== undefined ? Boolean(postFactors.overrode_pre_trade_defeater) : overridden,
    unplanned_revenge_reentry: Boolean(postFactors.unplanned_revenge_reentry),
  };

  let disciplineVerdict = 'PERMITTED';
  const tags = Array.isArray(trade.mistakeTags) ? [...trade.mistakeTags] : [];
  const addTag = (t) => { if (!tags.includes(t)) tags.push(t); };

  if (overrides.widened_stop_or_averaged_down) { disciplineVerdict = 'PROHIBITED'; addTag('widened_stop_or_averaged_down'); }
  if (overrides.unplanned_revenge_reentry) { disciplineVerdict = 'PROHIBITED'; addTag('unplanned_revenge_reentry'); }
  if (overrides.overrode_pre_trade_defeater) { if (disciplineVerdict !== 'PROHIBITED') disciplineVerdict = 'VIOLATION_LIKELY'; addTag('overrode_pre_trade_defeater'); }
  if (!overrides.documented_thesis_before_entry) addTag('unplanned_no_pre_trade_gate');

  const goodProcess = disciplineVerdict === 'PERMITTED' && !overridden && tags.length === 0;
  const pnl = Number(trade.realizedPnl || 0);
  const rMult = Number(trade.rMultiple || 0);
  const profitable = pnl >= 0;

  let processQuadrant = 'DISCIPLINED_WIN';
  if (goodProcess && profitable) processQuadrant = 'DISCIPLINED_WIN';
  else if (goodProcess && !profitable) processQuadrant = 'GOOD_PROCESS_LOSS';
  else if (!goodProcess && profitable) processQuadrant = 'LUCKY_BAD_HABIT';
  else processQuadrant = 'PREVENTABLE_LOSS';

  const counts = {};
  for (const prev of priorClosedTrades) {
    if (prev.tradeId === trade.tradeId) continue;
    for (const tg of (prev.mistakeTags || [])) counts[tg] = (counts[tg] || 0) + 1;
  }
  for (const tg of tags) counts[tg] = (counts[tg] || 0) + 1;

  const qs = [];
  if (processQuadrant === 'LUCKY_BAD_HABIT') {
    qs.push(`You made +$${pnl.toFixed(2)} on ${trade.symbol} (${trade.mode || 'PAPER'}), yet your process violated [${tags.join(', ') || 'pre-trade discipline'}]. If repeated 20 times, would expectancy remain positive?`);
    qs.push('What commitment rule converts this lucky profit into a repeatable, defined-risk edge?');
  } else if (processQuadrant === 'PREVENTABLE_LOSS') {
    qs.push(`This -$${Math.abs(pnl).toFixed(2)} loss on ${trade.symbol} (${trade.mode || 'PAPER'}) followed [${tags.join(', ') || 'overriding the gate'}]. Which pre-trade defeater warned you before entry?`);
    qs.push('How much drawdown would honoring your Lorenzen Commitment Store have avoided?');
  } else if (processQuadrant === 'GOOD_PROCESS_LOSS') {
    qs.push(`You honored your falsification stop on ${trade.symbol} (${rMult.toFixed(2)}R). Was the invalidation level technically sound?`);
  } else {
    qs.push(`Clean execution on ${trade.symbol} (+${rMult.toFixed(2)}R). Which regime condition drove this win—and what falsifies it next time?`);
  }
  for (const tg of tags) {
    if (counts[tg] >= 2) {
      qs.push(`Trade Memory Alert: '${tg}' has now appeared in ${counts[tg]} trades. What pre-market rule will eliminate this leak?`);
      break;
    }
  }

  return {
    processQuadrant,
    disciplineVerdict,
    mistakeTags: tags,
    postFactors: overrides,
    toulminWarrant: 'A completed trade reflects repeatable edge when pre-trade invalidation, position sizing, and written thesis rules were honored regardless of short-run P&L.',
    toulminRebuttal: 'Widening a stop mid-trade, overriding a pre-trade defeater, or revenge-trading invalidates process discipline even on a green trade.',
    socraticElenchusQuestions: qs,
    traderNotes: String(notes || '').slice(0, 500),
  };
}

function buildSocraticDebrief(trade) {
  const tags = Array.isArray(trade.mistakeTags) ? trade.mistakeTags : [];
  const quad = trade.processQuadrant || '';
  if (quad === 'LUCKY_BAD_HABIT') {
    return {
      title: 'Socratic Debrief: Process vs. Outcome Separation',
      beats: [
        { speaker_label: 'DESK TRADER', text: `I made +$${Number(trade.realizedPnl || 0).toFixed(2)} on ${trade.symbol}. Why is that flagged as a Lucky Bad Habit?` },
        { speaker_label: 'RISK MENTOR', text: 'Because short-run profit after breaching a stop or event defeater reinforces the exact behavior that later causes asymmetric account blow-ups.' },
        { speaker_label: 'DEVIL\'S ADVOCATE', text: 'If you ran that same rule override 25 times across shifting volatility regimes, one tail loss would erase multiple lucky wins.' },
        { speaker_label: 'RISK MENTOR', text: 'Audit process independently of P&L: log the rule breach honestly and tighten your Commitment Store before scaling live size.' },
      ],
    };
  }
  if (tags.includes('pre_event_iv_crush_exposure')) {
    return {
      title: 'Socratic Debrief: Event Implied Volatility Crush',
      beats: [
        { speaker_label: 'DESK TRADER', text: `Why can a long option on ${trade.symbol} lose money right after earnings even when the stock moves in my direction?` },
        { speaker_label: 'OPTIONS MENTOR', text: 'Pre-event uncertainty inflates implied volatility; once the catalyst resolves, Vega contraction deflates extrinsic premium immediately.' },
        { speaker_label: 'DEVIL\'S ADVOCATE', text: 'Unless the actual price move beats the market-priced implied move, a naked short-dated buyer loses to IV crush and rapid theta.' },
        { speaker_label: 'OPTIONS MENTOR', text: 'Neutralize event Vega with a defined-risk vertical spread or maintain a 30+ DTE exit buffer well clear of the catalyst.' },
      ],
    };
  }
  return {
    title: 'Socratic Debrief: Drawdown Asymmetry & Expectancy',
    beats: [
      { speaker_label: 'DESK TRADER', text: `How does ${trade.symbol} (${String(trade.strategy || '').replaceAll('_', ' ')}) affect my long-run expectancy?` },
      { speaker_label: 'RISK MENTOR', text: 'True expectancy equals (Win Rate × Avg Win R) minus (Loss Rate × Avg Loss R). One unplanned oversized loss drags expectancy negative fast.' },
      { speaker_label: 'DEVIL\'S ADVOCATE', text: 'Drawdown math is nonlinear: a 50% loss requires a 100% gain just to recover back to breakeven.' },
      { speaker_label: 'RISK MENTOR', text: 'Keep per-trade risk strictly capped at or below 2% equity, honor pre-trade falsification, and graduate to LIVE only after proven aligned PAPER expectancy.' },
    ],
  };
}

function parseCsvRows(csvText, mode = 'PAPER') {
  const normMode = String(mode || 'PAPER').toUpperCase() === 'LIVE' ? 'LIVE' : 'PAPER';
  const lines = String(csvText || '').trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { broker: 'generic', trades: [] };
  const splitLine = (line) => line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const headers = splitLine(lines[0]).map((h) => h.toLowerCase());
  const hset = new Set(headers);

  let broker = 'generic';
  if (hset.has('exec time') && hset.has('pos effect') && hset.has('symbol')) broker = 'thinkorswim';
  else if ((hset.has('t. price') || hset.has('tradeprice')) && hset.has('symbol')) broker = 'ibkr';
  else if (hset.has('instrument type') && hset.has('action')) broker = 'tastytrade';
  else if (hset.has('activity date') && hset.has('instrument') && hset.has('trans code')) broker = 'robinhood';

  const toNum = (s) => {
    const c = String(s || '').replace(/[$,+]/g, '').trim();
    return c ? Number(c) : 0;
  };
  const inferOcc = (sym) => {
    const clean = String(sym || '').toUpperCase().replace(/\s+/g, '');
    const m = clean.match(/^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/);
    if (m) return { und: m[1], occ: clean, isOpt: true, strat: m[3] === 'C' ? 'long_call' : 'long_put' };
    return { und: clean, occ: '', isOpt: false, strat: 'long_stock' };
  };

  let fills = [];
  if (broker === 'thinkorswim') {
    // v0.2 Multi-leg grouping for ThinkOrSwim vertical spreads & 4-leg iron condors
    const optGroups = new Map();
    for (let i = 1; i < lines.length; i += 1) {
      const vals = splitLine(lines[i]);
      const row = {};
      headers.forEach((h, idx) => { row[h] = vals[idx] ?? ''; });
      const sym = (row.symbol || '').toUpperCase();
      if (!sym) continue;
      const side = (row.side || '').toUpperCase().startsWith('B') ? 'buy' : 'sell';
      const pos = (row['pos effect'] || '').toUpperCase().includes('OPEN') ? 'OPEN' : 'CLOSE';
      const qty = Math.abs(toNum(row.qty));
      const px = Math.abs(toNum(row['net price'] || row.price));
      const otype = (row.type || '').toUpperCase();
      const strike = toNum(row.strike);
      const isOpt = otype === 'CALL' || otype === 'PUT' || strike > 0;
      const exp = row.exp || '';
      const ts = row['exec time'] || '';
      if (!isOpt) {
        fills.push({ symbol: sym, occSymbol: '', assetType: 'equity', strategy: side === 'buy' ? 'long_stock' : 'short_stock', side, pos, quantity: qty, price: px, timestamp: ts });
      } else {
        const gkey = `${ts}|${sym}|${exp}|${pos}`;
        const list = optGroups.get(gkey) || [];
        list.push({ symbol: sym, optionType: otype.toLowerCase(), strike, exp, side, pos, quantity: qty, price: px, occSymbol: formatOccSymbol(sym, exp, otype || 'C', strike), timestamp: ts });
        optGroups.set(gkey, list);
      }
    }
    for (const legs of optGroups.values()) {
      if (legs.length === 2 && legs[0].optionType === legs[1].optionType) {
        const buys = legs.filter((l) => l.side === 'buy');
        const sells = legs.filter((l) => l.side === 'sell');
        if (buys.length === 1 && sells.length === 1) {
          const width = Math.abs(buys[0].strike - sells[0].strike);
          const netPx = roundTo(Math.abs(sells[0].price - buys[0].price), 4);
          const pos = legs[0].pos;
          const isCredit = pos === 'OPEN' ? (sells[0].price >= buys[0].price) : (buys[0].price >= sells[0].price);
          const keyOcc = `${legs[0].symbol}_${legs[0].exp}_${legs[0].optionType}_${Math.min(buys[0].strike, sells[0].strike)}_${Math.max(buys[0].strike, sells[0].strike)}`;
          fills.push({
            symbol: legs[0].symbol,
            occSymbol: keyOcc.slice(0, 32),
            assetType: 'option',
            strategy: isCredit ? 'vertical_credit_spread' : 'vertical_debit_spread',
            side: isCredit ? 'sell' : 'buy',
            pos,
            quantity: Math.min(buys[0].quantity, sells[0].quantity),
            price: netPx,
            plannedRisk: isCredit ? roundTo((width - netPx) * Math.min(buys[0].quantity, sells[0].quantity) * 100, 2) : roundTo(netPx * Math.min(buys[0].quantity, sells[0].quantity) * 100, 2),
            timestamp: legs[0].timestamp,
          });
          continue;
        }
      }
      if (legs.length === 4) {
        const puts = legs.filter((l) => l.optionType === 'put');
        const calls = legs.filter((l) => l.optionType === 'call');
        if (puts.length === 2 && calls.length === 2) {
          const width = Math.max(Math.abs(puts[0].strike - puts[1].strike), Math.abs(calls[0].strike - calls[1].strike));
          const netCredit = roundTo(Math.abs(legs.filter((l) => l.side === 'sell').reduce((a, l) => a + l.price, 0) - legs.filter((l) => l.side === 'buy').reduce((a, l) => a + l.price, 0)), 4);
          const qty = Math.min(...legs.map((l) => l.quantity));
          fills.push({
            symbol: legs[0].symbol,
            occSymbol: `${legs[0].symbol}_${legs[0].exp}_IC`.slice(0, 32),
            assetType: 'option',
            strategy: 'iron_condor',
            side: 'sell',
            pos: legs[0].pos,
            quantity: qty,
            price: netCredit,
            plannedRisk: roundTo(Math.max(50, (width - netCredit) * qty * 100), 2),
            timestamp: legs[0].timestamp,
          });
          continue;
        }
      }
      for (const leg of legs) {
        fills.push({
          symbol: leg.symbol, occSymbol: leg.occSymbol, assetType: 'option',
          strategy: leg.optionType === 'put' ? 'long_put' : 'long_call',
          side: leg.side, pos: leg.pos, quantity: leg.quantity, price: leg.price, timestamp: leg.timestamp,
        });
      }
    }
  } else {
    for (let i = 1; i < lines.length; i += 1) {
      const vals = splitLine(lines[i]);
      const row = {};
      headers.forEach((h, idx) => { row[h] = vals[idx] ?? ''; });
      if (broker === 'ibkr') {
        const info = inferOcc(row.symbol);
        const qtyRaw = toNum(row.quantity);
        const side = qtyRaw >= 0 ? 'buy' : 'sell';
        const code = (row.code || '').toUpperCase();
        fills.push({
          symbol: info.und, occSymbol: info.occ,
          assetType: info.isOpt || (row['asset category'] || '').toLowerCase().includes('opt') ? 'option' : 'equity',
          strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
          side, pos: code.includes('O') ? 'OPEN' : (code.includes('C') ? 'CLOSE' : 'AUTO'),
          quantity: Math.abs(qtyRaw), price: toNum(row['t. price'] || row.tradeprice), timestamp: row['date/time'] || '',
        });
      } else if (broker === 'tastytrade') {
        const info = inferOcc(row.symbol);
        const action = (row.action || '').toUpperCase();
        const side = action.includes('BUY') ? 'buy' : 'sell';
        fills.push({
          symbol: info.und, occSymbol: info.occ,
          assetType: info.isOpt || (row['instrument type'] || '').toLowerCase().includes('option') ? 'option' : 'equity',
          strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
          side, pos: action.includes('OPEN') ? 'OPEN' : (action.includes('CLOSE') ? 'CLOSE' : 'AUTO'),
          quantity: Math.abs(toNum(row.quantity)), price: Math.abs(toNum(row['average price'] || row.price)), timestamp: row.date || '',
        });
      } else if (broker === 'robinhood') {
        const info = inferOcc(row.instrument);
        const code = (row['trans code'] || '').toUpperCase();
        const side = ['BUY', 'BTO', 'BTC'].includes(code) ? 'buy' : 'sell';
        fills.push({
          symbol: info.und, occSymbol: info.occ,
          assetType: info.isOpt || ['BTO', 'STC', 'STO', 'BTC'].includes(code) ? 'option' : 'equity',
          strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
          side, pos: ['BUY', 'BTO', 'STO'].includes(code) ? 'OPEN' : (['SELL', 'STC', 'BTC'].includes(code) ? 'CLOSE' : 'AUTO'),
          quantity: Math.abs(toNum(row.quantity)), price: Math.abs(toNum(row.price)), timestamp: row['activity date'] || '',
        });
      } else {
        const sym = (row.symbol || '').toUpperCase();
        const strat = (row.strategy || 'long_stock').toLowerCase();
        const isOpt = !EQUITY_STRATEGIES.has(strat);
        const exitPx = row.exit_price !== '' && row.exit_price !== undefined ? toNum(row.exit_price) : null;
        fills.push({
          symbol: sym, occSymbol: row.occ_symbol || '', assetType: isOpt ? 'option' : 'equity', strategy: strat,
          side: (row.side || 'buy').toLowerCase(), pos: exitPx !== null ? 'ROUNDTRIP' : 'AUTO',
          quantity: Math.abs(toNum(row.quantity || row.qty)), price: toNum(row.entry_price || row.price),
          exitPrice: exitPx, plannedRisk: row.planned_risk_dollars ? toNum(row.planned_risk_dollars) : null, timestamp: row.opened_at || '',
        });
      }
    }
  }

  const openLots = new Map();
  const trades = [];
  const venue = ALLOWED_VENUES.has(broker) ? broker : 'generic';

  const makeTradeRecord = (opener, exitPrice) => {
    const mult = opener.assetType === 'equity' ? 1 : 100;
    const estRisk = opener.plannedRisk || Math.max(50, roundTo(opener.price * opener.quantity * mult * 0.05, 2));
    const closed = exitPrice !== null && exitPrice !== undefined;
    const realizedPnl = closed
      ? computeRealizedPnl({ strategy: opener.strategy, side: opener.side, quantity: opener.quantity, entryPrice: opener.price, exitPrice })
      : null;
    const rMultiple = closed && estRisk > 0 ? roundTo(realizedPnl / estRisk, 3) : null;
    const trd = {
      tradeId: `trd_${crypto.randomBytes(6).toString('hex')}`,
      planId: '',
      mode: normMode,
      brokerVenue: venue,
      clientOrderId: '',
      envelopeHash: '',
      symbol: opener.symbol,
      occSymbol: (opener.occSymbol || '').slice(0, 32),
      assetType: opener.assetType,
      strategy: opener.strategy,
      side: opener.side,
      quantity: opener.quantity,
      entryPrice: roundTo(opener.price, 4),
      exitPrice: closed ? roundTo(exitPrice, 4) : null,
      plannedRiskDollars: roundTo(estRisk, 2),
      fillSource: 'csv',
      gateStatus: 'OVERRIDDEN',
      overridden: true,
      overrideReason: `Imported (${normMode}) from ${broker} CSV without a prior pre-trade plan.`,
      status: closed ? 'CLOSED' : 'OPEN',
      realizedPnl,
      rMultiple,
      processQuadrant: '',
      mistakeTags: ['unplanned_no_pre_trade_gate'],
      openedAt: new Date().toISOString(),
      closedAt: closed ? new Date().toISOString() : null,
    };
    if (closed) {
      const autopsy = evaluateAutopsy(trd, [], {});
      trd.processQuadrant = autopsy.processQuadrant;
      trd.mistakeTags = autopsy.mistakeTags;
      trd.autopsy = autopsy;
    }
    return trd;
  };

  for (const f of fills) {
    if (!(f.quantity > 0) || !f.symbol) continue;
    if (f.pos === 'ROUNDTRIP') { trades.push(makeTradeRecord(f, f.exitPrice)); continue; }
    const key = f.occSymbol || f.symbol;
    const queue = openLots.get(key) || [];
    const isClose = f.pos === 'CLOSE' || (f.pos === 'AUTO' && queue.length > 0 && queue[0].side !== f.side);
    if (isClose && queue.length > 0) {
      const opener = queue.shift();
      trades.push(makeTradeRecord({ ...opener, quantity: Math.min(opener.quantity, f.quantity) }, f.price));
    } else {
      queue.push(f);
      openLots.set(key, queue);
    }
  }
  for (const queue of openLots.values()) {
    for (const opener of queue) trades.push(makeTradeRecord(opener, null));
  }

  return { broker, mode: normMode, parsedFills: fills.length, trades };
}

function evaluateGraduationGate(paperTrades, liveTrades) {
  const closedLive = liveTrades.filter((t) => t.status === 'CLOSED');
  const recentLive = [...closedLive].sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
  let consecLivePreventable = 0;
  for (const t of recentLive) {
    if (t.processQuadrant === 'PREVENTABLE_LOSS') consecLivePreventable += 1;
    else break;
  }
  if (consecLivePreventable >= 2) {
    return {
      recommendation: 'DEMOTE_TO_PAPER',
      reason: `Live tilt alert: ${consecLivePreventable} consecutive PREVENTABLE_LOSS live trades detected. Drop back to PAPER until discipline resets.`,
      blockers: ['Reset discipline in PAPER before risking more live capital.'],
      paperProgress: { alignedPaperTrades: 0, requiredAlignedTrades: 10 },
    };
  }

  const closedPaper = paperTrades.filter((t) => t.status === 'CLOSED');
  const alignedPaper = closedPaper.filter((t) => !t.overridden);
  const overriddenPaper = closedPaper.filter((t) => Boolean(t.overridden));
  const overrideRate = closedPaper.length ? (overriddenPaper.length / closedPaper.length) : 0;
  const avgAlignedR = alignedPaper.length
    ? roundTo(alignedPaper.reduce((acc, t) => acc + Number(t.rMultiple || 0), 0) / alignedPaper.length, 3)
    : 0;

  const blockers = [];
  if (alignedPaper.length < 10) blockers.push(`Log ${10 - alignedPaper.length} more closed ALIGNED paper trade(s) (${alignedPaper.length}/10).`);
  if (alignedPaper.length > 0 && avgAlignedR <= 0) blockers.push(`Aligned paper avg R (${avgAlignedR}R) must be > 0.0R.`);
  if (closedPaper.length > 0 && overrideRate > 0.2) blockers.push(`Paper override rate (${(overrideRate * 100).toFixed(1)}%) exceeds <= 20% bar.`);

  const ready = blockers.length === 0;
  return {
    recommendation: ready ? 'READY_FOR_LIVE' : 'STAY_IN_PAPER',
    reason: ready
      ? `Paper discipline verified (${alignedPaper.length} aligned trades, avg ${avgAlignedR}R, ${(overrideRate * 100).toFixed(1)}% overrides). Ready to promote carefully to LIVE.`
      : 'Continue building verified aligned expectancy in PAPER before scaling live capital.',
    blockers,
    paperProgress: {
      closedPaperTrades: closedPaper.length,
      alignedPaperTrades: alignedPaper.length,
      requiredAlignedTrades: 10,
      avgAlignedR,
      overrideRatePct: roundTo(overrideRate * 100, 1),
    },
  };
}

function computeScoreboard(trades = [], modeFilter = 'ALL') {
  const normFilter = String(modeFilter || 'ALL').toUpperCase();
  const paperTrades = trades.filter((t) => (t.mode || 'PAPER') === 'PAPER');
  const liveTrades = trades.filter((t) => (t.mode || 'PAPER') === 'LIVE');
  const scoped = normFilter === 'PAPER' ? paperTrades : (normFilter === 'LIVE' ? liveTrades : trades);

  const closed = scoped.filter((t) => t.status === 'CLOSED' && t.realizedPnl !== null && t.realizedPnl !== undefined);
  const openCount = scoped.filter((t) => t.status === 'OPEN').length;

  const bucketStats = (items) => {
    const n = items.length;
    if (!n) return { count: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, avgR: 0, expectancyR: 0 };
    const wins = items.filter((t) => Number(t.realizedPnl) >= 0);
    const losses = items.filter((t) => Number(t.realizedPnl) < 0);
    const winRate = wins.length / n;
    const netPnl = roundTo(items.reduce((acc, t) => acc + Number(t.realizedPnl || 0), 0), 2);
    const avgR = roundTo(items.reduce((acc, t) => acc + Number(t.rMultiple || 0), 0) / n, 3);
    const avgWinR = wins.length ? wins.reduce((acc, t) => acc + Math.abs(Number(t.rMultiple || 0)), 0) / wins.length : 0;
    const avgLossR = losses.length ? losses.reduce((acc, t) => acc + Math.abs(Number(t.rMultiple || 0)), 0) / losses.length : 1;
    const expectancyR = roundTo((winRate * avgWinR) - ((1 - winRate) * avgLossR), 3);
    return { count: n, wins: wins.length, losses: losses.length, winRate: roundTo(winRate * 100, 1), netPnl, avgR, expectancyR };
  };

  const aligned = closed.filter((t) => !t.overridden);
  const overridden = closed.filter((t) => Boolean(t.overridden));
  const matrix = { DISCIPLINED_WIN: 0, GOOD_PROCESS_LOSS: 0, LUCKY_BAD_HABIT: 0, PREVENTABLE_LOSS: 0 };
  const tagMap = new Map();

  for (const t of closed) {
    const q = t.processQuadrant || (!t.overridden ? (Number(t.realizedPnl) >= 0 ? 'DISCIPLINED_WIN' : 'GOOD_PROCESS_LOSS') : (Number(t.realizedPnl) >= 0 ? 'LUCKY_BAD_HABIT' : 'PREVENTABLE_LOSS'));
    if (matrix[q] !== undefined) matrix[q] += 1;
  }
  // Repeat mistake radar spans BOTH PAPER and LIVE so habits never leak across modes
  for (const t of trades.filter((x) => x.status === 'CLOSED')) {
    for (const tg of (t.mistakeTags || [])) {
      const cur = tagMap.get(tg) || { tag: tg, count: 0, netPnl: 0 };
      cur.count += 1;
      cur.netPnl = roundTo(cur.netPnl + Number(t.realizedPnl || 0), 2);
      tagMap.set(tg, cur);
    }
  }

  const preventableLossDollars = roundTo(
    overridden.filter((t) => Number(t.realizedPnl) < 0).reduce((acc, t) => acc + Math.abs(Number(t.realizedPnl || 0)), 0),
    2,
  );
  const repeatMistakeRadar = [...tagMap.values()].sort((a, b) => b.count - a.count).slice(0, 8);

  return {
    modeFilter: normFilter,
    totalTrades: scoped.length,
    openCount,
    closedCount: closed.length,
    paperCount: paperTrades.length,
    liveCount: liveTrades.length,
    alignedBucket: bucketStats(aligned),
    overriddenBucket: bucketStats(overridden),
    preventableLossDollars,
    processMatrix: matrix,
    repeatMistakeRadar,
    graduationGate: evaluateGraduationGate(paperTrades, liveTrades),
  };
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR));

app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/health', (_req, res) => res.json({ status: 'ok', app: 'neev-trade-lab', version: '0.2.0' }));
app.get('/api/commitments/defaults', (_req, res) => res.json({ commitments: DEFAULT_COMMITMENTS }));

app.get('/api/alpaca/status', (_req, res) => {
  const rawUrl = (process.env.APCA_API_BASE_URL || 'https://paper-api.alpaca.markets').trim();
  let host = '';
  try { host = new URL(rawUrl).hostname.toLowerCase(); } catch { host = ''; }
  const paperSafe = ALLOWED_ALPACA_PAPER_HOSTS.has(host);
  const configured = paperSafe && Boolean(process.env.APCA_API_KEY_ID && process.env.APCA_API_SECRET_KEY);
  res.json({
    configured,
    paperOnlyEnforced: true,
    baseUrl: paperSafe ? rawUrl : 'https://paper-api.alpaca.markets',
    mode: configured ? 'paper_keys_ready' : 'keys_not_set',
  });
});

app.get('/api/samples/csv', (_req, res) => {
  const files = fs.existsSync(SAMPLE_DIR) ? fs.readdirSync(SAMPLE_DIR).filter((f) => f.endsWith('.csv')).sort() : [];
  res.json({ samples: files });
});

app.post('/api/gate/evaluate', (req, res) => {
  try { res.json(evaluatePreTradePlan(req.body || {})); }
  catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

app.post('/api/parse/csv', (req, res) => {
  try {
    let csvText = String(req.body?.csvText || '');
    const sampleName = String(req.body?.sampleName || '').trim();
    const mode = String(req.body?.mode || 'PAPER');
    if (!csvText && sampleName) {
      const target = path.join(SAMPLE_DIR, path.basename(sampleName));
      if (!fs.existsSync(target)) return res.status(404).json({ error: `Sample not found: ${sampleName}` });
      csvText = fs.readFileSync(target, 'utf-8');
    }
    if (!csvText.trim()) return res.status(400).json({ error: 'CSV content is empty.' });
    res.json(parseCsvRows(csvText, mode));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
});

app.post('/api/autopsy/evaluate', (req, res) => {
  try {
    const trade = req.body?.trade;
    if (!trade || typeof trade !== 'object') return res.status(400).json({ error: 'trade object is required' });
    const exitPrice = optNum(req.body?.exitPrice ?? trade.exitPrice);
    if (exitPrice === null) return res.status(400).json({ error: 'exitPrice is required' });
    const realizedPnl = computeRealizedPnl({
      strategy: trade.strategy, side: trade.side,
      quantity: Number(trade.quantity || 1), entryPrice: Number(trade.entryPrice || 0), exitPrice,
    });
    const risk = Number(trade.plannedRiskDollars || 100);
    const rMultiple = risk > 0 ? roundTo(realizedPnl / risk, 3) : 0;
    const closedTrade = {
      ...trade, exitPrice: roundTo(exitPrice, 4), realizedPnl, rMultiple,
      status: 'CLOSED', closedAt: trade.closedAt || new Date().toISOString(),
    };
    const prior = Array.isArray(req.body?.priorClosedTrades) ? req.body.priorClosedTrades : [];
    const autopsy = evaluateAutopsy(closedTrade, prior, req.body?.postFactors || {}, req.body?.notes || '');
    res.json({
      closedTrade: { ...closedTrade, processQuadrant: autopsy.processQuadrant, mistakeTags: autopsy.mistakeTags },
      autopsy,
    });
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
});

app.post('/api/autopsy/debrief', (req, res) => {
  const trade = req.body?.trade || { symbol: 'PORTFOLIO', strategy: 'long_stock', realizedPnl: 0, mistakeTags: [] };
  res.json(buildSocraticDebrief(trade));
});

app.post('/api/scoreboard/compute', (req, res) => {
  const trades = Array.isArray(req.body?.trades) ? req.body.trades : [];
  const modeFilter = String(req.body?.modeFilter || 'ALL');
  res.json(computeScoreboard(trades, modeFilter));
});

// ---------------------------------------------------------------------------
// Live Market OHLCV Candlestick Feed (Yahoo Finance + Deterministic Fallback)
// ---------------------------------------------------------------------------
const CANDLE_RANGE_MAP = {
  '5d': { range: '5d', interval: '30m', bars: 65, stepSec: 1800 },
  '1mo': { range: '1mo', interval: '1d', bars: 22, stepSec: 86400 },
  '3mo': { range: '3mo', interval: '1d', bars: 65, stepSec: 86400 },
  '6mo': { range: '6mo', interval: '1d', bars: 126, stepSec: 86400 },
  '1y': { range: '1y', interval: '1d', bars: 252, stepSec: 86400 },
};
const candleCache = new Map();
const CANDLE_CACHE_TTL_MS = 180_000;

function formatCandleDate(tsSec, isIntraday) {
  const d = new Date(tsSec * 1000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[d.getUTCMonth()];
  const day = String(d.getUTCDate()).padStart(2, '0');
  if (isIntraday) {
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${mon} ${day} ${hh}:${mm}`;
  }
  return `${mon} ${day}, ${d.getUTCFullYear()}`;
}

function buildSimulatedCandles(symbol, cfg, anchorPrice) {
  let seed = 0;
  for (let i = 0; i < symbol.length; i += 1) seed = (seed * 31 + symbol.charCodeAt(i)) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const targetClose = Number.isFinite(anchorPrice) && anchorPrice > 0 ? anchorPrice : 150;
  const isIntraday = cfg.interval.endsWith('m') || cfg.interval.endsWith('h');
  const nowSec = Math.floor(Date.now() / 1000);
  const rawCloses = [1];
  const volScale = isIntraday ? 0.0055 : 0.017;
  for (let i = 1; i < cfg.bars; i += 1) {
    const drift = (rand() - 0.485) * 2 * volScale;
    rawCloses.push(Math.max(0.25, rawCloses[i - 1] * (1 + drift)));
  }
  const scale = targetClose / rawCloses[rawCloses.length - 1];
  const candles = [];
  for (let i = 0; i < cfg.bars; i += 1) {
    const t = nowSec - (cfg.bars - 1 - i) * cfg.stepSec;
    const c = roundTo(rawCloses[i] * scale, 2);
    const prev = i > 0 ? roundTo(rawCloses[i - 1] * scale, 2) : roundTo(c * (1 - (rand() - 0.5) * volScale), 2);
    const o = roundTo(prev * (1 + (rand() - 0.5) * volScale * 0.4), 2);
    const spread = Math.max(0.05, Math.abs(c - o) + c * volScale * (0.35 + rand() * 0.7));
    const h = roundTo(Math.max(o, c) + spread * (0.25 + rand() * 0.45), 2);
    const l = roundTo(Math.max(0.01, Math.min(o, c) - spread * (0.25 + rand() * 0.45)), 2);
    const v = Math.round((8e6 + rand() * 34e6) * (isIntraday ? 0.12 : 1));
    candles.push({ t, date: formatCandleDate(t, isIntraday), o, h, l, c, v });
  }
  const last = candles[candles.length - 1];
  const prevC = candles.length > 1 ? candles[candles.length - 2].c : last.o;
  const change = roundTo(last.c - prevC, 2);
  const changePct = prevC > 0 ? roundTo((change / prevC) * 100, 2) : 0;
  return {
    symbol,
    exchangeName: 'SIMULATED',
    currency: 'USD',
    range: cfg.range,
    interval: cfg.interval,
    isIntraday,
    source: 'simulated_fallback',
    regularMarketPrice: last.c,
    previousClose: prevC,
    change,
    changePct,
    candles,
  };
}

app.get('/api/market/candles', async (req, res) => {
  const rawSym = String(req.query?.symbol || 'AAPL').trim().toUpperCase();
  const symbol = /^[A-Z0-9.\-^]{1,12}$/.test(rawSym) ? rawSym : 'AAPL';
  const rawRange = String(req.query?.range || '3mo').trim().toLowerCase();
  const cfg = CANDLE_RANGE_MAP[rawRange] || CANDLE_RANGE_MAP['3mo'];
  const anchorPrice = optNum(req.query?.anchor);
  const cacheKey = `${symbol}|${cfg.range}|${cfg.interval}`;

  const cached = candleCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < CANDLE_CACHE_TTL_MS) {
    return res.json(cached.data);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${cfg.range}&interval=${cfg.interval}&includePrePost=false`;
    const upstream = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
    const json = await upstream.json();
    const result = json?.chart?.result?.[0];
    if (!result) throw new Error('Empty chart result');
    const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
    const quote = result?.indicators?.quote?.[0] || {};
    const opens = quote.open || [];
    const highs = quote.high || [];
    const lows = quote.low || [];
    const closes = quote.close || [];
    const volumes = quote.volume || [];
    const isIntraday = cfg.interval.endsWith('m') || cfg.interval.endsWith('h');

    const candles = [];
    for (let i = 0; i < timestamps.length; i += 1) {
      const o = opens[i];
      const h = highs[i];
      const l = lows[i];
      const c = closes[i];
      if (![o, h, l, c].every((x) => typeof x === 'number' && Number.isFinite(x) && x > 0)) continue;
      candles.push({
        t: timestamps[i],
        date: formatCandleDate(timestamps[i], isIntraday),
        o: roundTo(o, 2),
        h: roundTo(h, 2),
        l: roundTo(l, 2),
        c: roundTo(c, 2),
        v: Number.isFinite(volumes[i]) ? Math.round(volumes[i]) : 0,
      });
    }
    if (candles.length < 3) throw new Error('Insufficient OHLC bars');

    const meta = result.meta || {};
    const last = candles[candles.length - 1];
    const prevBarClose = candles.length > 1 ? candles[candles.length - 2].c : last.o;
    const regularMarketPrice = Number.isFinite(meta.regularMarketPrice) ? roundTo(meta.regularMarketPrice, 2) : last.c;
    const previousClose = Number.isFinite(meta.chartPreviousClose) && !isIntraday
      ? prevBarClose
      : (Number.isFinite(meta.previousClose) ? roundTo(meta.previousClose, 2) : prevBarClose);
    const change = roundTo(regularMarketPrice - prevBarClose, 2);
    const changePct = prevBarClose > 0 ? roundTo((change / prevBarClose) * 100, 2) : 0;

    const payload = {
      symbol: meta.symbol || symbol,
      exchangeName: meta.fullExchangeName || meta.exchangeName || 'US',
      currency: meta.currency || 'USD',
      range: cfg.range,
      interval: cfg.interval,
      isIntraday,
      source: 'yahoo_live',
      regularMarketPrice,
      previousClose,
      change,
      changePct,
      candles,
    };
    if (candleCache.size > 120) candleCache.clear();
    candleCache.set(cacheKey, { ts: Date.now(), data: payload });
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.json(payload);
  } catch (err) {
    const fallback = buildSimulatedCandles(symbol, cfg, anchorPrice);
    fallback.fallbackReason = String(err?.message || err);
    return res.json(fallback);
  } finally {
    clearTimeout(timer);
  }
});

// ---------------------------------------------------------------------------
// Docked Online Trading Knowledge Adapter Proxy (neev-director Spec v6.8)
// ---------------------------------------------------------------------------
const NEEV_DIRECTOR_URL = (
  process.env.NEEV_DIRECTOR_URL || 'https://neev-director-836890780989.us-east1.run.app'
).replace(/\/+$/, '');
const TUTOR_DOMAIN_ID = 'online_trading';

async function fetchDirectorJson(routePath, { method = 'GET', body = null, timeoutMs = 18000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const opts = {
      method,
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(`${NEEV_DIRECTOR_URL}${routePath}`, opts);
    const text = await resp.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: `Unexpected upstream response (HTTP ${resp.status})` };
    }
    if (!resp.ok) {
      throw new Error(parsed?.error || `Neev-Director returned HTTP ${resp.status}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/tutor/status', async (_req, res) => {
  try {
    const [slm, starters] = await Promise.all([
      fetchDirectorJson('/api/slm/status', { timeoutMs: 8000 }),
      fetchDirectorJson(`/api/starter-questions?domain=${TUTOR_DOMAIN_ID}`, { timeoutMs: 8000 }).catch(() => ({ questions: [] })),
    ]);
    res.json({
      online: true,
      directorUrl: NEEV_DIRECTOR_URL,
      domainId: TUTOR_DOMAIN_ID,
      slmReady: Boolean(slm?.ready),
      slmMode: slm?.mode || 'SYMBOLIC',
      starterQuestions: Array.isArray(starters?.questions) ? starters.questions.slice(0, 8) : [],
    });
  } catch (err) {
    res.json({
      online: false,
      directorUrl: NEEV_DIRECTOR_URL,
      domainId: TUTOR_DOMAIN_ID,
      slmReady: false,
      slmMode: 'OFFLINE',
      starterQuestions: [],
      error: String(err?.message || err),
    });
  }
});

app.post('/api/tutor/ask', async (req, res) => {
  const rawQuery = String(req.body?.query || '').trim().slice(0, 400);
  if (!rawQuery) return res.status(400).json({ error: 'query is required' });
  const selectedProofId = String(req.body?.selected_proof_id || '').trim() || undefined;
  try {
    const payload = {
      domain_id: TUTOR_DOMAIN_ID,
      query: rawQuery,
    };
    if (selectedProofId) payload.selected_proof_id = selectedProofId;
    const story = await fetchDirectorJson('/api/ask', { method: 'POST', body: payload });
    res.json({
      ...story,
      directorUrl: NEEV_DIRECTOR_URL,
      directorStageUrl: `/director/?domain=${TUTOR_DOMAIN_ID}&q=${encodeURIComponent(rawQuery)}`,
    });
  } catch (err) {
    res.status(502).json({
      error: `Online Trading Adapter unavailable: ${String(err?.message || err)}`,
      directorUrl: NEEV_DIRECTOR_URL,
    });
  }
});

app.post('/api/tutor/tts', async (req, res) => {
  const text = String(req.body?.text || '').trim().slice(0, 600);
  if (!text) return res.status(400).json({ error: 'text is required' });
  const voice = String(req.body?.voice || 'Kore').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const resp = await fetch(`${NEEV_DIRECTOR_URL}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice, engine: 'local_kokoro' }),
      signal: controller.signal,
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    res.status(resp.status);
    res.setHeader('Content-Type', resp.headers.get('content-type') || 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    const usedEngine = resp.headers.get('x-tts-engine');
    if (usedEngine) res.setHeader('X-TTS-Engine', usedEngine);
    res.send(buf);
  } catch (err) {
    res.status(502).json({ error: `Voice synthesis unavailable: ${String(err?.message || err)}` });
  } finally {
    clearTimeout(timer);
  }
});

app.post('/api/tutor/funnel', async (req, res) => {
  const rawQuery = String(req.body?.query || '').trim().slice(0, 400);
  if (!rawQuery) return res.status(400).json({ error: 'query is required' });
  try {
    const step1 = await fetchDirectorJson('/api/funnel/step1', {
      method: 'POST',
      body: { domain_id: TUTOR_DOMAIN_ID, query: rawQuery },
    });
    res.json({
      ...step1,
      directorUrl: NEEV_DIRECTOR_URL,
      directorStageUrl: `/director/?domain=${TUTOR_DOMAIN_ID}&q=${encodeURIComponent(rawQuery)}`,
    });
  } catch (err) {
    res.status(502).json({
      error: `Online Trading Adapter unavailable: ${String(err?.message || err)}`,
      directorUrl: NEEV_DIRECTOR_URL,
    });
  }
});

app.get('/api/tutor/graph', async (_req, res) => {
  try {
    const graph = await fetchDirectorJson(`/api/kb/graph?domain=${TUTOR_DOMAIN_ID}`, { timeoutMs: 12000 });
    res.json(graph);
  } catch (err) {
    res.status(502).json({ error: `Adapter TBox Knowledge Graph unavailable: ${String(err?.message || err)}` });
  }
});

app.post('/api/tutor/graph/ingest', async (req, res) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const payload = {
      domain_id: TUTOR_DOMAIN_ID,
      concept: req.body?.concept || {},
      edges: Array.isArray(req.body?.edges) ? req.body.edges : [],
      overwrite: Boolean(req.body?.overwrite),
    };
    const upstream = await fetch(`${NEEV_DIRECTOR_URL}/api/kb/graph/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await upstream.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { error: text || `HTTP ${upstream.status}` }; }
    res.status(upstream.status).json(json);
  } catch (err) {
    res.status(502).json({ error: `Adapter TBox ingestion failed: ${String(err?.message || err)}` });
  } finally {
    clearTimeout(timer);
  }
});

// Same-origin /director/ proxy so opening the Full Animated Voice Stage reuses ONE single browser tab cleanly
const DIRECTOR_FETCH_SHIM = `<script>(function(){const orig=window.fetch.bind(window);window.fetch=function(input,init){if(typeof input==='string'&&(input.startsWith('/api/')||input.startsWith('/auth/'))){return orig('/director'+input,init);}return orig(input,init);};})();</script>`;

app.get(['/director', '/director/'], async (req, res) => {
  if (req.path === '/director') {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect(302, `/director/${qs}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const upstream = await fetch(`${NEEV_DIRECTOR_URL}/`, { signal: controller.signal });
    let html = await upstream.text();
    html = html
      .replace('<head>', `<head>${DIRECTOR_FETCH_SHIM}`)
      .replaceAll('href="/api/', 'href="/director/api/')
      .replaceAll('href="/auth/', 'href="/director/auth/');
    res.status(upstream.status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
  } catch (err) {
    res.status(502).send(`Voice Stage unavailable: ${String(err?.message || err)}`);
  } finally {
    clearTimeout(timer);
  }
});

app.all('/director/*', async (req, res) => {
  const relPath = req.originalUrl.replace(/^\/director/, '') || '/';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const opts = {
      method: req.method,
      headers: { Accept: req.headers.accept || '*/*' },
      signal: controller.signal,
    };
    if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(req.body || {});
    }
    const upstream = await fetch(`${NEEV_DIRECTOR_URL}${relPath}`, opts);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.status(upstream.status);
    const ctype = upstream.headers.get('content-type');
    if (ctype) res.setHeader('Content-Type', ctype);
    const ttsEng = upstream.headers.get('x-tts-engine');
    if (ttsEng) res.setHeader('X-TTS-Engine', ttsEng);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  } catch (err) {
    res.status(502).json({ error: `Voice stage proxy failed: ${String(err?.message || err)}` });
  } finally {
    clearTimeout(timer);
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`Neev Trade Lab v0.2 listening on http://localhost:${port}`);
});
