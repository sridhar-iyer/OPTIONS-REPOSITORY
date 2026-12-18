"""Pre-Trade Logic Gate: Kleene K3 completeness + Neev AST exact math + Prakken/Sartor factor gate + Steel-Man."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from neev_trade_lab.models import EQUITY_STRATEGIES, GateVerdict, TradePlan
from neev_trade_lab.neev_client import NeevKernelClient


def _seal_hash(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _build_steelman_counter(
    plan: TradePlan,
    metrics: dict[str, Any],
    active_defeaters: list[str],
) -> str:
    """Anti-sycophantic Steel-Man counter-thesis tailored to strategy & active defeaters."""
    sym = plan.symbol or "this instrument"
    if active_defeaters:
        joined = ", ".join(active_defeaters)
        return (
            f"Strongest counter-case: active risk defeater(s) [{joined}] override your directional thesis on {sym}. "
            "Unless neutralized by a documented hedge, limit collar, or sufficient exit buffer, the asymmetric tail cost outweighs the setup."
        )
    strat = plan.strategy
    if strat == "long_stock":
        be = metrics.get("entry_price")
        stop = metrics.get("stop_price")
        if be is None or stop is None:
            return (
                f"Strongest counter-case: without an explicit entry and hard stop/invalidation price on {sym}, "
                "your downside risk is unbounded (Kleene K3 INSUFFICIENT_FACTS). Define the exact price that falsifies this trade before sizing."
            )
        return (
            f"Strongest counter-case: if {sym} gaps overnight below your ${stop} stop from ${be}, "
            "actual slippage can exceed planned 1R risk—confirm no unpriced earnings/macro catalyst sits inside your holding window."
        )
    if strat == "short_stock":
        return (
            f"Strongest counter-case: short equity carries theoretically uncapped upside squeeze risk on {sym}; "
            "confirm borrow availability, short-squeeze catalysts, and strict stop-limit discipline."
        )
    if strat in ("long_call", "long_put"):
        be = metrics.get("breakeven")
        return (
            f"Strongest counter-case: even if {sym} drifts your way, negative theta and any post-catalyst IV contraction "
            f"will erode extrinsic value unless spot clears ${be} before decay accelerates."
        )
    if strat == "vertical_debit_spread":
        return (
            f"Strongest counter-case: capping your upside at the short strike limits windfalls while still exposing 100% of the debit "
            f"if {sym} stalls below breakeven through expiration."
        )
    if strat in ("vertical_credit_spread", "iron_condor"):
        max_loss = metrics.get("max_loss_dollars")
        max_gain = metrics.get("max_profit_dollars")
        return (
            f"Strongest counter-case: defined-risk credit structures earn small frequent gains (${max_gain}) but absorb steep asymmetric "
            f"drawdowns (${max_loss}) on a single trend breakout or gap—verify you can absorb a full max-loss event cleanly."
        )
    if strat == "covered_call":
        return (
            f"Strongest counter-case: the short call caps upside above ${plan.strike} while leaving you exposed to full equity downside "
            f"below breakeven (${metrics.get('breakeven')}) if {sym} trends lower."
        )
    return f"Strongest counter-case: verify what observable price or volatility event falsifies your thesis on {sym} before entry."


def evaluate_pre_trade_plan(
    plan: TradePlan,
    client: NeevKernelClient | None = None,
) -> GateVerdict:
    """Evaluate a proposed Equity or Options trade against Kleene K3, Neev AST math, and Prakken/Sartor rules."""
    neev = client or NeevKernelClient()
    missing_fields: list[str] = []
    formula_proofs: list[dict[str, Any]] = []
    metrics: dict[str, Any] = {}
    neev_modes: set[str] = set()

    if not plan.symbol:
        missing_fields.append("symbol")
    if plan.account_equity <= 0:
        missing_fields.append("account_equity")
    if plan.max_risk_pct <= 0:
        missing_fields.append("max_risk_pct")

    max_risk_budget = round(max(0.0, plan.account_equity) * max(0.0, plan.max_risk_pct), 2)
    metrics["account_equity"] = round(plan.account_equity, 2)
    metrics["max_risk_pct"] = round(plan.max_risk_pct, 4)
    metrics["max_risk_budget_dollars"] = max_risk_budget

    # Optional bid-ask spread in bps via Neev AST
    spread_bps: float | None = None
    if plan.bid is not None and plan.ask is not None and plan.ask >= plan.bid and (plan.bid + plan.ask) > 0:
        mid = (plan.bid + plan.ask) / 2.0
        sp_res = neev.evaluate_formula(
            "bid_ask_spread_bps_formula",
            {"ask": plan.ask, "bid": plan.bid, "mid": mid},
        )
        formula_proofs.append(sp_res)
        neev_modes.add(str(sp_res.get("_neev_mode", "offline_deterministic")))
        if sp_res.get("kleene_status") == "VERIFIED" and sp_res.get("value") is not None:
            spread_bps = round(float(sp_res["value"]), 2)
            metrics["bid_ask_spread_bps"] = spread_bps

    # ------------------------------------------------------------------
    # Strategy-specific Kleene K3 validation + Neev AST exact computation
    # ------------------------------------------------------------------
    planned_risk_dollars: float | None = None
    recommended_debrief = "Explain disciplined position sizing and pre-trade execution risk gate"

    if plan.strategy in EQUITY_STRATEGIES:
        if plan.entry_price is None or plan.entry_price <= 0:
            missing_fields.append("entry_price")
        if plan.stop_price is None or plan.stop_price <= 0:
            missing_fields.append("stop_price")
        if plan.target_price is None or plan.target_price <= 0:
            missing_fields.append("target_price")

        if plan.entry_price and plan.stop_price and plan.target_price:
            metrics["entry_price"] = round(plan.entry_price, 4)
            metrics["stop_price"] = round(plan.stop_price, 4)
            metrics["target_price"] = round(plan.target_price, 4)

            if plan.strategy == "long_stock":
                stop_dist = plan.entry_price - plan.stop_price
                reward_dist = plan.target_price - plan.entry_price
                if stop_dist <= 0:
                    missing_fields.append("stop_price_below_entry")
                if reward_dist <= 0:
                    missing_fields.append("target_price_above_entry")
            else:
                stop_dist = plan.stop_price - plan.entry_price
                reward_dist = plan.entry_price - plan.target_price
                if stop_dist <= 0:
                    missing_fields.append("stop_price_above_entry")
                if reward_dist <= 0:
                    missing_fields.append("target_price_below_entry")

            if stop_dist > 0:
                ps_res = neev.evaluate_formula(
                    "position_size_shares_formula",
                    {"equity": plan.account_equity, "risk_pct": plan.max_risk_pct, "stop_distance": stop_dist},
                )
                formula_proofs.append(ps_res)
                neev_modes.add(str(ps_res.get("_neev_mode", "offline_deterministic")))
                max_shares = int(float(ps_res["value"])) if ps_res.get("value") is not None else 0
                actual_shares = plan.shares if (plan.shares is not None and plan.shares > 0) else max_shares
                planned_risk_dollars = round(actual_shares * stop_dist, 2)
                notional = round(actual_shares * plan.entry_price, 2)

                lev_res = neev.evaluate_formula(
                    "account_leverage_formula",
                    {"notional": notional, "equity": plan.account_equity},
                )
                formula_proofs.append(lev_res)
                neev_modes.add(str(lev_res.get("_neev_mode", "offline_deterministic")))

                metrics["stop_distance"] = round(stop_dist, 4)
                metrics["recommended_max_shares"] = max_shares
                metrics["planned_shares"] = actual_shares
                metrics["notional_dollars"] = notional
                metrics["account_leverage"] = round(float(lev_res["value"]), 3) if lev_res.get("value") is not None else None

            if stop_dist > 0 and reward_dist > 0:
                # Normalize directional distances onto Neev's exact reward_to_risk_formula
                rr_res = neev.evaluate_formula(
                    "reward_to_risk_formula",
                    {"target": 100.0 + reward_dist, "entry": 100.0, "stop": 100.0 - stop_dist},
                )
                formula_proofs.append(rr_res)
                neev_modes.add(str(rr_res.get("_neev_mode", "offline_deterministic")))
                if rr_res.get("value") is not None:
                    metrics["reward_to_risk"] = round(float(rr_res["value"]), 3)

    else:
        # Options strategies
        recommended_debrief = "Explain options pre-trade event volatility liquidity gate and IV crush"
        contracts = plan.contracts if (plan.contracts is not None and plan.contracts > 0) else None
        if contracts is None and plan.strategy != "covered_call":
            missing_fields.append("contracts")
        elif contracts is None and plan.strategy == "covered_call":
            if plan.shares and plan.shares >= 100:
                contracts = plan.shares // 100
            else:
                missing_fields.append("contracts_or_100_shares")

        if plan.strategy in ("long_call", "long_put"):
            if plan.strike is None or plan.strike <= 0:
                missing_fields.append("strike")
            if plan.premium is None or plan.premium <= 0:
                missing_fields.append("premium")
            if plan.strike and plan.premium and contracts:
                if plan.strategy == "long_call":
                    be_res = neev.evaluate_formula(
                        "long_call_breakeven_formula",
                        {"strike": plan.strike, "premium": plan.premium},
                    )
                    formula_proofs.append(be_res)
                    neev_modes.add(str(be_res.get("_neev_mode", "offline_deterministic")))
                    be = float(be_res["value"]) if be_res.get("value") is not None else plan.strike + plan.premium
                else:
                    be = round(plan.strike - plan.premium, 4)
                planned_risk_dollars = round(plan.premium * contracts * 100.0, 2)
                metrics["contracts"] = contracts
                metrics["breakeven"] = round(be, 4)
                metrics["max_loss_dollars"] = planned_risk_dollars
                metrics["max_profit_dollars"] = "UNLIMITED" if plan.strategy == "long_call" else round(max(0.0, be) * contracts * 100.0, 2)

        elif plan.strategy == "vertical_debit_spread":
            width = plan.width
            if width is None and plan.long_strike is not None and plan.short_strike is not None:
                width = abs(plan.short_strike - plan.long_strike)
            if width is None or width <= 0:
                missing_fields.append("width")
            if plan.premium is None or plan.premium <= 0:
                missing_fields.append("premium")
            if width and plan.premium is not None and plan.premium >= width:
                missing_fields.append("debit_must_be_less_than_width")
            if width and plan.premium and plan.premium < width and contracts:
                rr_res = neev.evaluate_formula(
                    "vertical_debit_spread_max_rr_formula",
                    {"width": width, "debit": plan.premium},
                )
                formula_proofs.append(rr_res)
                neev_modes.add(str(rr_res.get("_neev_mode", "offline_deterministic")))
                planned_risk_dollars = round(plan.premium * contracts * 100.0, 2)
                max_profit = round((width - plan.premium) * contracts * 100.0, 2)
                metrics["contracts"] = contracts
                metrics["width"] = round(width, 4)
                metrics["max_loss_dollars"] = planned_risk_dollars
                metrics["max_profit_dollars"] = max_profit
                metrics["reward_to_risk"] = round(float(rr_res["value"]), 3) if rr_res.get("value") is not None else None
                if plan.long_strike is not None:
                    metrics["breakeven"] = round(
                        plan.long_strike + plan.premium if plan.option_type != "put" else plan.long_strike - plan.premium,
                        4,
                    )

        elif plan.strategy in ("vertical_credit_spread", "iron_condor"):
            width = plan.width
            if width is None:
                if plan.strategy == "vertical_credit_spread" and plan.short_strike is not None and plan.long_strike is not None:
                    width = abs(plan.short_strike - plan.long_strike)
                elif plan.strategy == "iron_condor":
                    put_w = (
                        abs(plan.put_short_strike - plan.put_long_strike)
                        if plan.put_short_strike is not None and plan.put_long_strike is not None
                        else 0.0
                    )
                    call_w = (
                        abs(plan.call_long_strike - plan.call_short_strike)
                        if plan.call_long_strike is not None and plan.call_short_strike is not None
                        else 0.0
                    )
                    width = max(put_w, call_w) if max(put_w, call_w) > 0 else None
            if width is None or width <= 0:
                missing_fields.append("width")
            if plan.premium is None or plan.premium <= 0:
                missing_fields.append("premium")
            if width and plan.premium is not None and plan.premium >= width:
                missing_fields.append("credit_must_be_less_than_width")
            if width and plan.premium and plan.premium < width and contracts:
                ml_res = neev.evaluate_formula(
                    "vertical_credit_spread_max_loss_formula",
                    {"width": width, "credit": plan.premium, "contracts": float(contracts)},
                )
                formula_proofs.append(ml_res)
                neev_modes.add(str(ml_res.get("_neev_mode", "offline_deterministic")))
                planned_risk_dollars = round(float(ml_res["value"]), 2) if ml_res.get("value") is not None else round((width - plan.premium) * contracts * 100.0, 2)
                max_profit = round(plan.premium * contracts * 100.0, 2)
                metrics["contracts"] = contracts
                metrics["width"] = round(width, 4)
                metrics["max_loss_dollars"] = planned_risk_dollars
                metrics["max_profit_dollars"] = max_profit
                metrics["reward_to_risk"] = round(max_profit / planned_risk_dollars, 3) if planned_risk_dollars > 0 else None
                if plan.strategy == "iron_condor" and plan.put_short_strike and plan.call_short_strike:
                    metrics["lower_breakeven"] = round(plan.put_short_strike - plan.premium, 4)
                    metrics["upper_breakeven"] = round(plan.call_short_strike + plan.premium, 4)
                elif plan.short_strike is not None:
                    metrics["breakeven"] = round(
                        plan.short_strike - plan.premium if plan.option_type == "put" else plan.short_strike + plan.premium,
                        4,
                    )

        elif plan.strategy == "covered_call":
            if plan.entry_price is None or plan.entry_price <= 0:
                missing_fields.append("entry_price")
            if plan.strike is None or plan.strike <= 0:
                missing_fields.append("strike")
            if plan.premium is None or plan.premium < 0:
                missing_fields.append("premium")
            if plan.entry_price and plan.strike and plan.premium is not None and contracts:
                shares = plan.shares if (plan.shares and plan.shares >= 100) else contracts * 100
                cy_res = neev.evaluate_formula(
                    "covered_call_static_return_formula",
                    {"premium": plan.premium, "stock_entry": plan.entry_price},
                )
                formula_proofs.append(cy_res)
                neev_modes.add(str(cy_res.get("_neev_mode", "offline_deterministic")))
                be = round(plan.entry_price - plan.premium, 4)
                # Downside risk modeled to stop_price if given, else 10% equity shock floor for risk visibility
                if plan.stop_price and 0 < plan.stop_price < be:
                    planned_risk_dollars = round((be - plan.stop_price) * shares, 2)
                else:
                    planned_risk_dollars = round(max(0.0, be) * shares, 2)
                    if not plan.stop_price:
                        missing_fields.append("stop_price")
                metrics["contracts"] = contracts
                metrics["planned_shares"] = shares
                metrics["static_yield_pct"] = round(float(cy_res["value"]), 3) if cy_res.get("value") is not None else None
                metrics["breakeven"] = be
                metrics["max_profit_dollars"] = round(((plan.strike - plan.entry_price) + plan.premium) * shares, 2)
                metrics["max_loss_dollars"] = planned_risk_dollars

    risk_pct_actual: float | None = None
    if planned_risk_dollars is not None:
        metrics["planned_risk_dollars"] = planned_risk_dollars
        if plan.account_equity > 0:
            risk_pct_actual = round(planned_risk_dollars / plan.account_equity, 4)
            metrics["planned_risk_pct"] = risk_pct_actual

    # ------------------------------------------------------------------
    # Neev Prakken/Sartor Qualitative Factor Rules
    # ------------------------------------------------------------------
    within_2pct = risk_pct_actual is not None and risk_pct_actual <= min(0.02, plan.max_risk_pct + 1e-9)
    auto_wide_spread = spread_bps is not None and spread_bps > 150.0
    exec_overrides = {
        "risk_within_2pct_stop": bool(plan.factors.get("risk_within_2pct_stop", within_2pct)),
        "limit_collar_or_settled_cash": bool(plan.factors.get("limit_collar_or_settled_cash", True)),
        "uncollared_illiquid_market_order": bool(plan.factors.get("uncollared_illiquid_market_order", auto_wide_spread)),
        "margin_pdt_breach_under_25k": bool(plan.factors.get("margin_pdt_breach_under_25k", False)),
    }
    exec_eval = neev.evaluate_factors(
        "factor_rule:pre_trade_execution_risk_gate",
        exec_overrides,
        query=plan.thesis or f"{plan.strategy} on {plan.symbol}",
    )
    neev_modes.add(str(exec_eval.get("_neev_mode", "offline_deterministic")))
    factor_verdicts: dict[str, dict[str, Any]] = {"pre_trade_execution_risk_gate": exec_eval}

    active_defeaters: list[str] = []
    exec_pt = exec_eval.get("proof_tree") or {}
    exec_verdict = str(exec_pt.get("factor_verdict") or exec_pt.get("rule_verdict") or "PERMITTED")
    if exec_verdict in ("PROHIBITED", "VIOLATION_LIKELY"):
        if exec_overrides.get("margin_pdt_breach_under_25k") and not exec_overrides.get("limit_collar_or_settled_cash"):
            active_defeaters.append("margin_pdt_breach_under_25k")
        if exec_overrides.get("uncollared_illiquid_market_order") and not exec_overrides.get("limit_collar_or_settled_cash"):
            active_defeaters.append("uncollared_illiquid_market_order")

    warrant = str(exec_pt.get("warrant") or "")
    rebuttal = str(exec_pt.get("rebuttal") or "")

    opt_verdict = "PERMITTED"
    if plan.asset_type == "option":
        auto_pin_risk = (
            plan.dte is not None
            and plan.dte <= 1
            and plan.strategy in ("vertical_debit_spread", "vertical_credit_spread", "covered_call", "iron_condor")
        )
        auto_wide_opt = (
            plan.bid is not None
            and plan.ask is not None
            and plan.premium is not None
            and plan.premium > 0
            and ((plan.ask - plan.bid) / plan.premium) > 0.05
        )
        opt_overrides = {
            "defined_risk_spread_or_cap": bool(plan.factors.get("defined_risk_spread_or_cap", True)),
            "tight_liquid_option_chain": bool(plan.factors.get("tight_liquid_option_chain", not auto_wide_opt)),
            "sufficient_dte_exit_buffer": bool(
                plan.factors.get("sufficient_dte_exit_buffer", (plan.dte is None or plan.dte >= 14))
            ),
            "pre_event_iv_crush_exposure": bool(plan.factors.get("pre_event_iv_crush_exposure", False)),
            "wide_illiquid_option_spread": bool(plan.factors.get("wide_illiquid_option_spread", auto_wide_opt)),
            "short_dte_pin_assignment_hazard": bool(plan.factors.get("short_dte_pin_assignment_hazard", auto_pin_risk)),
        }
        opt_eval = neev.evaluate_factors(
            "factor_rule:options_event_iv_liquidity_gate",
            opt_overrides,
            query=plan.thesis or f"{plan.strategy} on {plan.symbol}",
        )
        neev_modes.add(str(opt_eval.get("_neev_mode", "offline_deterministic")))
        factor_verdicts["options_event_iv_liquidity_gate"] = opt_eval
        opt_pt = opt_eval.get("proof_tree") or {}
        opt_verdict = str(opt_pt.get("factor_verdict") or opt_pt.get("rule_verdict") or "PERMITTED")
        if opt_pt.get("warrant"):
            warrant = str(opt_pt["warrant"])
        if opt_pt.get("rebuttal"):
            rebuttal = str(opt_pt["rebuttal"])
        if opt_verdict in ("PROHIBITED", "VIOLATION_LIKELY"):
            if opt_overrides.get("short_dte_pin_assignment_hazard") and not opt_overrides.get("sufficient_dte_exit_buffer"):
                active_defeaters.append("short_dte_pin_assignment_hazard")
            if opt_overrides.get("pre_event_iv_crush_exposure") and not opt_overrides.get("sufficient_dte_exit_buffer"):
                active_defeaters.append("pre_event_iv_crush_exposure")
            if opt_overrides.get("wide_illiquid_option_spread") and not opt_overrides.get("tight_liquid_option_chain"):
                active_defeaters.append("wide_illiquid_option_spread")

    # Explicit > max_risk_pct cap violation check
    risk_cap_exceeded = (
        risk_pct_actual is not None and risk_pct_actual > (plan.max_risk_pct + 1e-6)
    )
    if risk_cap_exceeded:
        active_defeaters.append("risk_cap_exceeded")

    # Kleene K3 & final Gate status synthesis
    kleene_status = "INSUFFICIENT_FACTS" if missing_fields else "VERIFIED"
    if kleene_status == "INSUFFICIENT_FACTS" or risk_cap_exceeded or "PROHIBITED" in (exec_verdict, opt_verdict):
        gate_status = "BLOCKED"
    elif "VIOLATION_LIKELY" in (exec_verdict, opt_verdict) or not plan.thesis:
        gate_status = "CAUTION"
        if not plan.thesis:
            active_defeaters.append("missing_written_thesis")
    else:
        gate_status = "ALIGNED"

    steelman = _build_steelman_counter(plan, metrics, active_defeaters)
    neev_mode = "http_live" if "http_live" in neev_modes else "offline_deterministic"

    core_for_hash = {
        "plan_id": plan.plan_id,
        "gate_status": gate_status,
        "kleene_status": kleene_status,
        "missing_fields": missing_fields,
        "computed_metrics": metrics,
        "active_defeaters": active_defeaters,
    }
    return GateVerdict(
        plan_id=plan.plan_id,
        gate_status=gate_status,
        kleene_status=kleene_status,
        missing_fields=missing_fields,
        computed_metrics=metrics,
        formula_proofs=formula_proofs,
        factor_verdicts=factor_verdicts,
        active_defeaters=active_defeaters,
        steelman_counter=steelman,
        toulmin_warrant=warrant,
        toulmin_rebuttal=rebuttal,
        recommended_debrief_query=recommended_debrief,
        neev_mode=neev_mode,
        proof_hash=_seal_hash(core_for_hash),
    )
