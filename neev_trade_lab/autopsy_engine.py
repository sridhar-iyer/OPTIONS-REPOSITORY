"""Post-Trade Socratic Autopsy, 2x2 Process-vs-Outcome Matrix, Trade Memory & Aligned vs. Overridden ROI."""

from __future__ import annotations

from collections import Counter
from typing import Any

from neev_trade_lab.models import PaperTrade
from neev_trade_lab.neev_client import NeevKernelClient
from neev_trade_lab.paper_ledger import PaperLedgerStore


def _build_elenchus_questions(
    trade: PaperTrade,
    quadrant: str,
    mistake_tags: list[str],
    repeat_counts: dict[str, int],
) -> list[str]:
    qs: list[str] = []
    if quadrant == "LUCKY_BAD_HABIT":
        qs.append(
            f"You made +${trade.realized_pnl:.2f} on {trade.symbol}, yet your process violated [{', '.join(mistake_tags) or 'pre-trade discipline'}]. "
            "If you repeated this exact rule breach 20 times, would expectancy remain positive?"
        )
        qs.append("What single rule change would convert this lucky win into a repeatable, defined-risk edge?")
    elif quadrant == "PREVENTABLE_LOSS":
        qs.append(
            f"This -${abs(trade.realized_pnl or 0.0):.2f} loss on {trade.symbol} occurred after [{', '.join(mistake_tags) or 'overriding the gate'}]. "
            "Which active pre-trade defeater warned you before entry?"
        )
        qs.append("How much drawdown would you have avoided by respecting the Kleene/Prakken gate?")
    elif quadrant == "GOOD_PROCESS_LOSS":
        qs.append(
            f"You honored your plan on {trade.symbol} and capped the loss cleanly at {trade.r_multiple:+.2f}R. "
            "Was the invalidation level technically sound, or did noise stop you out?"
        )
    else:
        qs.append(
            f"Clean execution on {trade.symbol} ({trade.r_multiple:+.2f}R). "
            "Which market-regime condition actually drove this win—and what falsifies it next time?"
        )

    for tag, cnt in repeat_counts.items():
        if cnt >= 2:
            qs.append(
                f"Trade Memory Alert: '{tag}' has now appeared in {cnt} trades. What pre-market guardrail will break this habit?"
            )
            break
    return qs


def run_post_trade_autopsy(
    trade_id: str,
    ledger: PaperLedgerStore,
    client: NeevKernelClient | None = None,
    *,
    post_factors: dict[str, bool] | None = None,
    notes: str = "",
) -> dict[str, Any]:
    """Audit a closed paper trade on the 2x2 Process vs. Outcome Matrix via Neev's discipline factor rule."""
    neev = client or NeevKernelClient()
    trade = ledger.get_trade(trade_id)
    if trade is None:
        raise KeyError(f"Trade not found: {trade_id}")
    if trade.status != "CLOSED" or trade.realized_pnl is None:
        raise ValueError("Close the paper trade with an exit price before running a post-trade autopsy.")

    pf = dict(post_factors or {})
    overrides = {
        "honored_pre_trade_stop_and_size": bool(pf.get("honored_pre_trade_stop_and_size", not trade.overridden)),
        "documented_thesis_before_entry": bool(pf.get("documented_thesis_before_entry", bool(trade.plan_id))),
        "widened_stop_or_averaged_down": bool(pf.get("widened_stop_or_averaged_down", False)),
        "overrode_pre_trade_defeater": bool(pf.get("overrode_pre_trade_defeater", trade.overridden)),
        "unplanned_revenge_reentry": bool(pf.get("unplanned_revenge_reentry", False)),
    }
    factor_eval = neev.evaluate_factors(
        "factor_rule:post_trade_process_discipline_gate",
        overrides,
        query=notes or f"Post-trade discipline audit on {trade.symbol} {trade.strategy}",
    )
    pt = factor_eval.get("proof_tree") or {}
    rule_verdict = str(pt.get("factor_verdict") or pt.get("rule_verdict") or "PERMITTED")

    tags = list(trade.mistake_tags)
    if overrides["widened_stop_or_averaged_down"] and "widened_stop_or_averaged_down" not in tags:
        tags.append("widened_stop_or_averaged_down")
    if overrides["overrode_pre_trade_defeater"] and "overrode_pre_trade_defeater" not in tags:
        tags.append("overrode_pre_trade_defeater")
    if overrides["unplanned_revenge_reentry"] and "unplanned_revenge_reentry" not in tags:
        tags.append("unplanned_revenge_reentry")
    if not overrides["documented_thesis_before_entry"] and "unplanned_no_pre_trade_gate" not in tags:
        tags.append("unplanned_no_pre_trade_gate")

    good_process = (rule_verdict == "PERMITTED") and (not trade.overridden) and (not tags)
    profitable = trade.realized_pnl >= 0.0

    if good_process and profitable:
        quadrant = "DISCIPLINED_WIN"
    elif good_process and not profitable:
        quadrant = "GOOD_PROCESS_LOSS"
    elif (not good_process) and profitable:
        quadrant = "LUCKY_BAD_HABIT"
    else:
        quadrant = "PREVENTABLE_LOSS"

    # Trade Memory: count repeats across closed trades including this one
    all_closed = [t for t in ledger.list_trades(status="CLOSED") if t.trade_id != trade.trade_id]
    repeat_counter: Counter[str] = Counter()
    for prev in all_closed:
        for tg in prev.mistake_tags:
            repeat_counter[tg] += 1
    for tg in tags:
        repeat_counter[tg] += 1
    repeat_counts = {tg: repeat_counter[tg] for tg in tags}

    elenchus = _build_elenchus_questions(trade, quadrant, tags, repeat_counts)

    debrief_query = (
        "Explain post-trade process vs outcome discipline and lucky wins"
        if quadrant == "LUCKY_BAD_HABIT"
        else (
            "Explain event implied volatility crush and options pre-trade liquidity gate"
            if "pre_event_iv_crush_exposure" in tags
            else "Explain drawdown asymmetry, risk of ruin, and trade expectancy"
        )
    )

    autopsy_payload = {
        "trade_id": trade.trade_id,
        "symbol": trade.symbol,
        "strategy": trade.strategy,
        "realized_pnl": trade.realized_pnl,
        "r_multiple": trade.r_multiple,
        "process_quadrant": quadrant,
        "discipline_verdict": rule_verdict,
        "post_factors": overrides,
        "mistake_tags": tags,
        "repeat_mistake_counts": repeat_counts,
        "toulmin_warrant": str(pt.get("warrant") or ""),
        "toulmin_rebuttal": str(pt.get("rebuttal") or ""),
        "socratic_elenchus_questions": elenchus,
        "recommended_neev_debrief_query": debrief_query,
        "trader_notes": notes.strip(),
        "neev_mode": str(factor_eval.get("_neev_mode", "offline_deterministic")),
    }
    updated = ledger.update_autopsy(
        trade.trade_id,
        process_quadrant=quadrant,
        mistake_tags=tags,
        autopsy_json=autopsy_payload,
    )
    return {"trade": updated.to_dict(), "autopsy": autopsy_payload}


def compute_scoreboard(
    ledger: PaperLedgerStore,
    client: NeevKernelClient | None = None,
) -> dict[str, Any]:
    """Compute Aligned vs. Overridden ROI scoreboard, 2x2 Matrix, Neev AST Expectancy, and Repeat Leak Radar."""
    neev = client or NeevKernelClient()
    all_trades = ledger.list_trades()
    closed = [t for t in all_trades if t.status == "CLOSED" and t.realized_pnl is not None]
    open_trades = [t for t in all_trades if t.status == "OPEN"]

    def _bucket_stats(items: list[PaperTrade]) -> dict[str, Any]:
        n = len(items)
        if n == 0:
            return {
                "count": 0,
                "wins": 0,
                "losses": 0,
                "win_rate": 0.0,
                "net_pnl": 0.0,
                "avg_r": 0.0,
                "expectancy_r": 0.0,
                "expectancy_proof_hash": "",
            }
        wins = [t for t in items if (t.realized_pnl or 0.0) >= 0.0]
        losses = [t for t in items if (t.realized_pnl or 0.0) < 0.0]
        win_rate = len(wins) / n
        net_pnl = round(sum(t.realized_pnl or 0.0 for t in items), 2)
        avg_r = round(sum(t.r_multiple or 0.0 for t in items) / n, 3)
        avg_win_r = (sum(abs(t.r_multiple or 0.0) for t in wins) / len(wins)) if wins else 0.0
        avg_loss_r = (sum(abs(t.r_multiple or 0.0) for t in losses) / len(losses)) if losses else 1.0
        exp_res = neev.evaluate_formula(
            "trade_expectancy_r_formula",
            {"win_rate": round(win_rate, 6), "avg_win_r": round(avg_win_r, 6), "avg_loss_r": max(0.0001, round(avg_loss_r, 6))},
        )
        exp_val = round(float(exp_res["value"]), 3) if exp_res.get("value") is not None else avg_r
        return {
            "count": n,
            "wins": len(wins),
            "losses": len(losses),
            "win_rate": round(win_rate * 100.0, 1),
            "net_pnl": net_pnl,
            "avg_r": avg_r,
            "expectancy_r": exp_val,
            "expectancy_proof_hash": str(exp_res.get("proof_hash") or ""),
        }

    aligned_closed = [t for t in closed if not t.overridden]
    overridden_closed = [t for t in closed if t.overridden]

    quadrants: Counter[str] = Counter()
    mistake_counts: Counter[str] = Counter()
    mistake_pnl: dict[str, float] = {}

    for t in closed:
        q = t.process_quadrant
        if not q:
            if not t.overridden and (t.realized_pnl or 0.0) >= 0:
                q = "DISCIPLINED_WIN"
            elif not t.overridden:
                q = "GOOD_PROCESS_LOSS"
            elif (t.realized_pnl or 0.0) >= 0:
                q = "LUCKY_BAD_HABIT"
            else:
                q = "PREVENTABLE_LOSS"
        quadrants[q] += 1
        for tag in t.mistake_tags:
            mistake_counts[tag] += 1
            mistake_pnl[tag] = round(mistake_pnl.get(tag, 0.0) + (t.realized_pnl or 0.0), 2)

    preventable_loss_dollars = round(
        sum(abs(t.realized_pnl or 0.0) for t in overridden_closed if (t.realized_pnl or 0.0) < 0.0),
        2,
    )
    repeat_radar = [
        {"tag": tag, "count": cnt, "net_pnl": mistake_pnl.get(tag, 0.0)}
        for tag, cnt in mistake_counts.most_common(8)
    ]

    return {
        "total_trades": len(all_trades),
        "open_count": len(open_trades),
        "closed_count": len(closed),
        "overall": _bucket_stats(closed),
        "aligned_bucket": _bucket_stats(aligned_closed),
        "overridden_bucket": _bucket_stats(overridden_closed),
        "preventable_loss_dollars": preventable_loss_dollars,
        "process_matrix": {
            "DISCIPLINED_WIN": quadrants["DISCIPLINED_WIN"],
            "GOOD_PROCESS_LOSS": quadrants["GOOD_PROCESS_LOSS"],
            "LUCKY_BAD_HABIT": quadrants["LUCKY_BAD_HABIT"],
            "PREVENTABLE_LOSS": quadrants["PREVENTABLE_LOSS"],
        },
        "repeat_mistake_radar": repeat_radar,
        "by_fill_source": {
            src: len([t for t in all_trades if t.fill_source == src])
            for src in ("ledger", "csv", "alpaca_paper")
        },
    }
