"""Lorenzen Personal Commitment Store — explicit trader axioms checked before every order."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from neev_trade_lab.models import GateVerdict, TradePlan


@dataclass
class CommitmentRule:
    key: str
    title: str
    description: str
    active: bool = True
    threshold: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def default_commitments() -> list[CommitmentRule]:
    return [
        CommitmentRule(
            key="max_risk_per_trade_2pct",
            title="Max 2% Risk Per Trade",
            description="Never risk more than 2.0% of account equity on any single equity or options trade.",
            active=True,
            threshold=0.02,
        ),
        CommitmentRule(
            key="no_pre_event_iv_crush",
            title="No Pre-Event IV Crush Exposure",
            description="Never buy naked short-dated options into earnings or FOMC implied volatility crush.",
            active=True,
        ),
        CommitmentRule(
            key="no_short_dte_pin_risk",
            title="No Expiration Pin / Assignment Risk",
            description="Never hold short option strikes into expiration afternoon pin risk.",
            active=True,
        ),
        CommitmentRule(
            key="daily_max_loss_2r_killswitch",
            title="Daily -2.0R Drawdown Kill-Switch",
            description="Stand aside and revert to PAPER mode once realized daily loss reaches -2.0R.",
            active=True,
            threshold=-2.0,
        ),
        CommitmentRule(
            key="limit_orders_only_options",
            title="Limit Orders Only (No Uncollared Illiquid Market Orders)",
            description="Attach limit collars on all options and thin-book entries to cap execution slippage.",
            active=True,
        ),
        CommitmentRule(
            key="written_falsification_required",
            title="Popperian Falsification Required",
            description="Lock an explicit pre-trade thesis and invalidation condition before submitting any order.",
            active=True,
        ),
    ]


@dataclass
class CommitmentContradiction:
    commitment_key: str
    title: str
    reason: str
    severity: str = "HARD"  # HARD | SOFT

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def evaluate_commitments(
    plan: TradePlan,
    verdict: GateVerdict,
    commitments: list[CommitmentRule] | None = None,
    *,
    daily_realized_r: float = 0.0,
) -> list[CommitmentContradiction]:
    """Cross-check a proposed trade & session drawdown against the trader's Lorenzen Commitment Store."""
    rules = commitments if commitments is not None else default_commitments()
    active_map = {r.key: r for r in rules if r.active}
    contradictions: list[CommitmentContradiction] = []
    m = verdict.computed_metrics or {}
    defeaters = set(verdict.active_defeaters or [])

    if "max_risk_per_trade_2pct" in active_map:
        cap = float(active_map["max_risk_per_trade_2pct"].threshold or 0.02)
        actual_pct = m.get("planned_risk_pct")
        if actual_pct is not None and float(actual_pct) > cap + 1e-6:
            contradictions.append(
                CommitmentContradiction(
                    commitment_key="max_risk_per_trade_2pct",
                    title=active_map["max_risk_per_trade_2pct"].title,
                    reason=f"Planned risk ({float(actual_pct)*100:.2f}%) contradicts your <= {cap*100:.2f}% per-trade commitment.",
                    severity="HARD",
                )
            )

    if "no_pre_event_iv_crush" in active_map and "pre_event_iv_crush_exposure" in defeaters:
        contradictions.append(
            CommitmentContradiction(
                commitment_key="no_pre_event_iv_crush",
                title=active_map["no_pre_event_iv_crush"].title,
                reason="Active pre_event_iv_crush_exposure contradicts your commitment against pre-event IV crush.",
                severity="HARD",
            )
        )

    if "no_short_dte_pin_risk" in active_map and "short_dte_pin_assignment_hazard" in defeaters:
        contradictions.append(
            CommitmentContradiction(
                commitment_key="no_short_dte_pin_risk",
                title=active_map["no_short_dte_pin_risk"].title,
                reason="Active short_dte_pin_assignment_hazard contradicts your commitment against expiration pin risk.",
                severity="HARD",
            )
        )

    if "daily_max_loss_2r_killswitch" in active_map:
        floor_r = float(active_map["daily_max_loss_2r_killswitch"].threshold or -2.0)
        if daily_realized_r <= floor_r + 1e-9:
            contradictions.append(
                CommitmentContradiction(
                    commitment_key="daily_max_loss_2r_killswitch",
                    title=active_map["daily_max_loss_2r_killswitch"].title,
                    reason=f"Today's realized drawdown ({daily_realized_r:+.2f}R) breached your {floor_r:.1f}R daily kill-switch. Stand aside or return to PAPER.",
                    severity="HARD",
                )
            )

    if "limit_orders_only_options" in active_map and (
        "uncollared_illiquid_market_order" in defeaters or "wide_illiquid_option_spread" in defeaters
    ):
        contradictions.append(
            CommitmentContradiction(
                commitment_key="limit_orders_only_options",
                title=active_map["limit_orders_only_options"].title,
                reason="Uncollared market order or wide illiquid spread contradicts your limit-collar execution commitment.",
                severity="HARD",
            )
        )

    if "written_falsification_required" in active_map and not (plan.thesis or plan.invalidation_note):
        contradictions.append(
            CommitmentContradiction(
                commitment_key="written_falsification_required",
                title=active_map["written_falsification_required"].title,
                reason="Missing written Popperian falsification / invalidation condition contradicts your pre-trade commitment.",
                severity="SOFT",
            )
        )

    return contradictions
