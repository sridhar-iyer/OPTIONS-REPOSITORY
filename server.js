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

function sha256Short(obj) {
  const canonical = JSON.stringify(obj, Object.keys(obj).sort());
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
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

function evaluatePreTradePlan(raw) {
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
  const planId = String(raw.plan_id || raw.planId || `plan_${crypto.randomBytes(6).toString('hex')}`);

  const plan = {
    planId,
    symbol,
    strategy,
    assetType,
    accountEquity,
    maxRiskPct,
    entryPrice,
    stopPrice,
    targetPrice,
    shares,
    contracts: contractsIn,
    strike,
    longStrike,
    shortStrike,
    optionType,
    expiration,
    dte,
    premium,
    width,
    bid,
    ask,
    thesis,
    factors,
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
      if (stopDist > 0 && rewardDist > 0) {
        metrics.reward_to_risk = roundTo(rewardDist / stopDist, 3);
      }
    }
  } else {
    let contracts = (contractsIn && contractsIn > 0) ? Math.floor(contractsIn) : null;
    if (!contracts && strategy !== 'covered_call') {
      missingFields.push('contracts');
    } else if (!contracts && strategy === 'covered_call') {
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
        const maxProfit = roundTo((width - premium) * contracts * 100, 2);
        metrics.contracts = contracts;
        metrics.width = roundTo(width, 4);
        metrics.max_loss_dollars = plannedRiskDollars;
        metrics.max_profit_dollars = maxProfit;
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
        if (stopPrice && stopPrice > 0 && stopPrice < be) {
          plannedRiskDollars = roundTo((be - stopPrice) * sh, 2);
        } else {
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

  // Prakken/Sartor Qualitative Factor Rules (zero magic floats)
  const autoWideSpread = spreadBps !== null && spreadBps > 150;
  const limitCollar = factors.limit_collar_or_settled_cash !== undefined ? Boolean(factors.limit_collar_or_settled_cash) : true;
  const illiquidMkt = factors.uncollared_illiquid_market_order !== undefined ? Boolean(factors.uncollared_illiquid_market_order) : autoWideSpread;
  const pdtBreach = Boolean(factors.margin_pdt_breach_under_25k);

  let execVerdict = 'PERMITTED';
  const activeDefeaters = [];
  if (pdtBreach && !limitCollar) {
    execVerdict = 'PROHIBITED';
    activeDefeaters.push('margin_pdt_breach_under_25k');
  } else if (illiquidMkt && !limitCollar) {
    execVerdict = 'VIOLATION_LIKELY';
    activeDefeaters.push('uncollared_illiquid_market_order');
  }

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

    if (pinRisk && !dteBuffer) {
      optVerdict = 'PROHIBITED';
      activeDefeaters.push('short_dte_pin_assignment_hazard');
    }
    if (ivCrush && !dteBuffer) {
      if (optVerdict !== 'PROHIBITED') optVerdict = 'VIOLATION_LIKELY';
      activeDefeaters.push('pre_event_iv_crush_exposure');
    }
    if (wideOpt && !tightChain) {
      if (optVerdict !== 'PROHIBITED') optVerdict = 'VIOLATION_LIKELY';
      activeDefeaters.push('wide_illiquid_option_spread');
    }
  }

  const riskCapExceeded = riskPctActual !== null && riskPctActual > (maxRiskPct + 1e-6);
  if (riskCapExceeded) activeDefeaters.push('risk_cap_exceeded');

  const kleeneStatus = missingFields.length > 0 ? 'INSUFFICIENT_FACTS' : 'VERIFIED';
  let gateStatus = 'ALIGNED';
  if (kleeneStatus === 'INSUFFICIENT_FACTS' || riskCapExceeded || execVerdict === 'PROHIBITED' || optVerdict === 'PROHIBITED') {
    gateStatus = 'BLOCKED';
  } else if (execVerdict === 'VIOLATION_LIKELY' || optVerdict === 'VIOLATION_LIKELY' || !thesis) {
    gateStatus = 'CAUTION';
    if (!thesis) activeDefeaters.push('missing_written_thesis');
  }

  const occSymbol = assetType === 'option' && (strike || shortStrike || longStrike) > 0
    ? formatOccSymbol(symbol, expiration, (strategy.includes('put') || optionType === 'put') ? 'P' : 'C', strike || shortStrike || longStrike)
    : '';

  const proofCore = { planId, symbol, strategy, gateStatus, kleeneStatus, missingFields, metrics, activeDefeaters };
  const verdict = {
    planId,
    gateStatus,
    kleeneStatus,
    missingFields,
    computedMetrics: metrics,
    activeDefeaters,
    occSymbol,
    steelmanCounter: buildSteelmanCounter(plan, metrics, activeDefeaters),
    toulminWarrant: warrant,
    toulminRebuttal: rebuttal,
    proofHash: sha256Short(proofCore),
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
    qs.push(`You made +$${pnl.toFixed(2)} on ${trade.symbol}, yet your process violated [${tags.join(', ') || 'pre-trade discipline'}]. If you repeated this exact rule breach 20 times, would expectancy remain positive?`);
    qs.push('What single pre-trade guardrail converts this lucky profit into a repeatable, defined-risk edge?');
  } else if (processQuadrant === 'PREVENTABLE_LOSS') {
    qs.push(`This -$${Math.abs(pnl).toFixed(2)} loss on ${trade.symbol} occurred after [${tags.join(', ') || 'overriding the gate'}]. Which active pre-trade defeater warned you before entry?`);
    qs.push('How much drawdown would you have avoided by honoring the Kleene/Prakken gate?');
  } else if (processQuadrant === 'GOOD_PROCESS_LOSS') {
    qs.push(`You honored your plan on ${trade.symbol} and capped the loss cleanly at ${rMult.toFixed(2)}R. Was the invalidation level technically sound, or did routine volatility stop you out?`);
  } else {
    qs.push(`Clean execution on ${trade.symbol} (+${rMult.toFixed(2)}R). Which market-regime condition actually drove this win—and what falsifies it next time?`);
  }
  for (const tg of tags) {
    if (counts[tg] >= 2) {
      qs.push(`Trade Memory Alert: '${tg}' has now appeared in ${counts[tg]} trades. What pre-market checklist rule will break this recurring leak?`);
      break;
    }
  }

  return {
    processQuadrant,
    disciplineVerdict,
    mistakeTags: tags,
    postFactors: overrides,
    toulminWarrant: 'A completed trade reflects repeatable edge when pre-trade invalidation, position sizing, and written thesis rules were honored regardless of short-run P&L.',
    toulminRebuttal: 'Widening a stop mid-trade, overriding a pre-trade defeater without a documented hedge, or revenge-trading after a loss invalidates process discipline even if the trade accidentally closed green.',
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
        { speaker_label: 'RISK MENTOR', text: 'Audit process independently of P&L: log the rule breach honestly and tighten your pre-trade gate before scaling position size.' },
      ],
    };
  }
  if (tags.includes('pre_event_iv_crush_exposure')) {
    return {
      title: 'Socratic Debrief: Event Implied Volatility Crush',
      beats: [
        { speaker_label: 'DESK TRADER', text: `Why can a long option on ${trade.symbol} lose money right after earnings even when the stock moves in my direction?` },
        { speaker_label: 'OPTIONS MENTOR', text: 'Pre-event uncertainty inflates implied volatility; the moment the catalyst resolves, Vega contraction deflates extrinsic premium immediately.' },
        { speaker_label: 'DEVIL\'S ADVOCATE', text: 'Unless the actual price move beats the market-priced implied move, a naked short-dated buyer loses to IV crush and rapid theta.' },
        { speaker_label: 'OPTIONS MENTOR', text: 'Neutralize event Vega with a defined-risk vertical spread or maintain a 30+ DTE exit buffer well clear of the catalyst.' },
      ],
    };
  }
  return {
    title: 'Socratic Debrief: Drawdown Asymmetry & Expectancy',
    beats: [
      { speaker_label: 'DESK TRADER', text: `How does ${trade.symbol} (${trade.strategy.replaceAll('_', ' ')}) affect my long-run trade expectancy?` },
      { speaker_label: 'RISK MENTOR', text: 'True expectancy equals (Win Rate × Avg Win R) minus (Loss Rate × Avg Loss R). One unplanned oversized loss drags expectancy negative fast.' },
      { speaker_label: 'DEVIL\'S ADVOCATE', text: 'Drawdown math is nonlinear: a 50% loss requires a 100% gain just to recover back to breakeven.' },
      { speaker_label: 'RISK MENTOR', text: 'Keep per-trade risk strictly capped at or below 2% equity, honor pre-trade invalidation, and track Aligned vs. Overridden expectancy.' },
    ],
  };
}

function parseCsvRows(csvText) {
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

  const fills = [];
  for (let i = 1; i < lines.length; i += 1) {
    const vals = splitLine(lines[i]);
    const row = {};
    headers.forEach((h, idx) => { row[h] = vals[idx] ?? ''; });

    if (broker === 'thinkorswim') {
      const sym = (row.symbol || '').toUpperCase();
      const side = (row.side || '').toUpperCase().startsWith('B') ? 'buy' : 'sell';
      const pos = (row['pos effect'] || '').toUpperCase().includes('OPEN') ? 'OPEN' : 'CLOSE';
      const qty = Math.abs(toNum(row.qty));
      const px = toNum(row['net price'] || row.price);
      const otype = (row.type || '').toUpperCase();
      const strike = toNum(row.strike);
      const isOpt = otype === 'CALL' || otype === 'PUT' || strike > 0;
      const occ = isOpt && strike > 0 ? formatOccSymbol(sym, row.exp || '', otype || 'C', strike) : '';
      fills.push({
        symbol: sym,
        occSymbol: occ,
        assetType: isOpt ? 'option' : 'equity',
        strategy: isOpt ? (otype === 'PUT' ? 'long_put' : 'long_call') : (side === 'buy' ? 'long_stock' : 'short_stock'),
        side,
        pos,
        quantity: qty,
        price: px,
        timestamp: row['exec time'] || new Date().toISOString(),
      });
    } else if (broker === 'ibkr') {
      const info = inferOcc(row.symbol);
      const qtyRaw = toNum(row.quantity);
      const side = qtyRaw >= 0 ? 'buy' : 'sell';
      const code = (row.code || '').toUpperCase();
      const pos = code.includes('O') ? 'OPEN' : (code.includes('C') ? 'CLOSE' : 'AUTO');
      fills.push({
        symbol: info.und,
        occSymbol: info.occ,
        assetType: info.isOpt || (row['asset category'] || '').toLowerCase().includes('opt') ? 'option' : 'equity',
        strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
        side,
        pos,
        quantity: Math.abs(qtyRaw),
        price: toNum(row['t. price'] || row.tradeprice),
        timestamp: row['date/time'] || new Date().toISOString(),
      });
    } else if (broker === 'tastytrade') {
      const info = inferOcc(row.symbol);
      const action = (row.action || '').toUpperCase();
      const side = action.includes('BUY') ? 'buy' : 'sell';
      const pos = action.includes('OPEN') ? 'OPEN' : (action.includes('CLOSE') ? 'CLOSE' : 'AUTO');
      fills.push({
        symbol: info.und,
        occSymbol: info.occ,
        assetType: info.isOpt || (row['instrument type'] || '').toLowerCase().includes('option') ? 'option' : 'equity',
        strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
        side,
        pos,
        quantity: Math.abs(toNum(row.quantity)),
        price: Math.abs(toNum(row['average price'] || row.price)),
        timestamp: row.date || new Date().toISOString(),
      });
    } else if (broker === 'robinhood') {
      const info = inferOcc(row.instrument);
      const code = (row['trans code'] || '').toUpperCase();
      const side = ['BUY', 'BTO', 'BTC'].includes(code) ? 'buy' : 'sell';
      const pos = ['BUY', 'BTO', 'STO'].includes(code) ? 'OPEN' : (['SELL', 'STC', 'BTC'].includes(code) ? 'CLOSE' : 'AUTO');
      fills.push({
        symbol: info.und,
        occSymbol: info.occ,
        assetType: info.isOpt || ['BTO', 'STC', 'STO', 'BTC'].includes(code) ? 'option' : 'equity',
        strategy: info.isOpt ? info.strat : (side === 'buy' ? 'long_stock' : 'short_stock'),
        side,
        pos,
        quantity: Math.abs(toNum(row.quantity)),
        price: Math.abs(toNum(row.price)),
        timestamp: row['activity date'] || new Date().toISOString(),
      });
    } else {
      const sym = (row.symbol || '').toUpperCase();
      const strat = (row.strategy || 'long_stock').toLowerCase();
      const isOpt = !EQUITY_STRATEGIES.has(strat);
      const exitPx = row.exit_price !== '' && row.exit_price !== undefined ? toNum(row.exit_price) : null;
      fills.push({
        symbol: sym,
        occSymbol: row.occ_symbol || '',
        assetType: isOpt ? 'option' : 'equity',
        strategy: strat,
        side: (row.side || 'buy').toLowerCase(),
        pos: exitPx !== null ? 'ROUNDTRIP' : 'AUTO',
        quantity: Math.abs(toNum(row.quantity || row.qty)),
        price: toNum(row.entry_price || row.price),
        exitPrice: exitPx,
        plannedRisk: row.planned_risk_dollars ? toNum(row.planned_risk_dollars) : null,
        timestamp: row.opened_at || new Date().toISOString(),
      });
    }
  }

  const openLots = new Map();
  const trades = [];

  const makeTradeRecord = (opener, exitPrice, closedAt) => {
    const mult = opener.assetType === 'equity' ? 1 : 100;
    const estRisk = opener.plannedRisk || Math.max(50, roundTo(opener.price * opener.quantity * mult * 0.05, 2));
    const closed = exitPrice !== null && exitPrice !== undefined;
    const realizedPnl = closed
      ? computeRealizedPnl({
          strategy: opener.strategy,
          side: opener.side,
          quantity: opener.quantity,
          entryPrice: opener.price,
          exitPrice,
        })
      : null;
    const rMultiple = closed && estRisk > 0 ? roundTo(realizedPnl / estRisk, 3) : null;
    const trd = {
      tradeId: `trd_${crypto.randomBytes(6).toString('hex')}`,
      planId: '',
      symbol: opener.symbol,
      occSymbol: opener.occSymbol || '',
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
      overrideReason: `Imported from ${broker} CSV without a prior pre-trade plan.`,
      status: closed ? 'CLOSED' : 'OPEN',
      realizedPnl,
      rMultiple,
      processQuadrant: '',
      mistakeTags: ['unplanned_no_pre_trade_gate'],
      openedAt: new Date().toISOString(),
      closedAt: closed ? (closedAt || new Date().toISOString()) : null,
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
    if (f.pos === 'ROUNDTRIP') {
      trades.push(makeTradeRecord(f, f.exitPrice, new Date().toISOString()));
      continue;
    }
    const key = f.occSymbol || f.symbol;
    const queue = openLots.get(key) || [];
    const isClose = f.pos === 'CLOSE' || (f.pos === 'AUTO' && queue.length > 0 && queue[0].side !== f.side);
    if (isClose && queue.length > 0) {
      const opener = queue.shift();
      trades.push(makeTradeRecord({ ...opener, quantity: Math.min(opener.quantity, f.quantity) }, f.price, new Date().toISOString()));
    } else {
      queue.push(f);
      openLots.set(key, queue);
    }
  }
  for (const queue of openLots.values()) {
    for (const opener of queue) trades.push(makeTradeRecord(opener, null, null));
  }

  return { broker, parsedFills: fills.length, trades };
}

function computeScoreboard(trades = []) {
  const closed = trades.filter((t) => t.status === 'CLOSED' && t.realizedPnl !== null && t.realizedPnl !== undefined);
  const openCount = trades.filter((t) => t.status === 'OPEN').length;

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
    totalTrades: trades.length,
    openCount,
    closedCount: closed.length,
    alignedBucket: bucketStats(aligned),
    overriddenBucket: bucketStats(overridden),
    preventableLossDollars,
    processMatrix: matrix,
    repeatMistakeRadar,
  };
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR));

app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/health', (_req, res) => res.json({ status: 'ok', app: 'neev-trade-lab' }));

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
  try {
    res.json(evaluatePreTradePlan(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
});

app.post('/api/parse/csv', (req, res) => {
  try {
    let csvText = String(req.body?.csvText || '');
    const sampleName = String(req.body?.sampleName || '').trim();
    if (!csvText && sampleName) {
      const target = path.join(SAMPLE_DIR, path.basename(sampleName));
      if (!fs.existsSync(target)) return res.status(404).json({ error: `Sample not found: ${sampleName}` });
      csvText = fs.readFileSync(target, 'utf-8');
    }
    if (!csvText.trim()) return res.status(400).json({ error: 'CSV content is empty.' });
    res.json(parseCsvRows(csvText));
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
      strategy: trade.strategy,
      side: trade.side,
      quantity: Number(trade.quantity || 1),
      entryPrice: Number(trade.entryPrice || 0),
      exitPrice,
    });
    const risk = Number(trade.plannedRiskDollars || 100);
    const rMultiple = risk > 0 ? roundTo(realizedPnl / risk, 3) : 0;
    const closedTrade = {
      ...trade,
      exitPrice: roundTo(exitPrice, 4),
      realizedPnl,
      rMultiple,
      status: 'CLOSED',
      closedAt: trade.closedAt || new Date().toISOString(),
    };
    const prior = Array.isArray(req.body?.priorClosedTrades) ? req.body.priorClosedTrades : [];
    const autopsy = evaluateAutopsy(closedTrade, prior, req.body?.postFactors || {}, req.body?.notes || '');
    res.json({
      closedTrade: {
        ...closedTrade,
        processQuadrant: autopsy.processQuadrant,
        mistakeTags: autopsy.mistakeTags,
      },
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
  res.json(computeScoreboard(trades));
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`Neev Trade Lab listening on http://localhost:${port}`);
});
