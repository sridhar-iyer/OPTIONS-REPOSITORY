"""Typed domain models for Equities + Options paper trading plans, gates, fills, and autopsies."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any
import uuid


EQUITY_STRATEGIES = ("long_stock", "short_stock")
OPTION_STRATEGIES = (
    "long_call",
    "long_put",
    "vertical_debit_spread",
    "vertical_credit_spread",
    "covered_call",
    "iron_condor",
)
ALL_STRATEGIES = EQUITY_STRATEGIES + OPTION_STRATEGIES

FILL_SOURCES = ("ledger", "csv", "alpaca_paper")
GATE_STATUSES = ("ALIGNED", "CAUTION", "BLOCKED", "OVERRIDDEN")
PROCESS_QUADRANTS = (
    "DISCIPLINED_WIN",
    "GOOD_PROCESS_LOSS",
    "LUCKY_BAD_HABIT",
    "PREVENTABLE_LOSS",
)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def format_occ_symbol(
    underlying: str,
    expiration: str,
    right: str,
    strike: float,
) -> str:
    """Format a standard OCC option symbol, e.g. AAPL260619C00195000."""
    sym = "".join(ch for ch in str(underlying or "").upper() if ch.isalnum())[:6]
    exp_clean = str(expiration or "").strip().replace("-", "")
    if len(exp_clean) == 8:
        yymmdd = exp_clean[2:]
    elif len(exp_clean) == 6:
        yymmdd = exp_clean
    else:
        yymmdd = "000000"
    cp = "P" if str(right or "C").strip().upper().startswith("P") else "C"
    strike_int = int(round(float(strike) * 1000))
    return f"{sym}{yymmdd}{cp}{strike_int:08d}"


@dataclass
class TradePlan:
    symbol: str
    strategy: str
    account_equity: float
    max_risk_pct: float = 0.02
    entry_price: float | None = None
    stop_price: float | None = None
    target_price: float | None = None
    shares: int | None = None
    contracts: int | None = None
    strike: float | None = None
    short_strike: float | None = None
    long_strike: float | None = None
    put_short_strike: float | None = None
    put_long_strike: float | None = None
    call_short_strike: float | None = None
    call_long_strike: float | None = None
    option_type: str = "call"  # "call" | "put"
    expiration: str = ""  # YYYY-MM-DD
    dte: int | None = None
    premium: float | None = None  # debit paid or credit received per share
    width: float | None = None
    bid: float | None = None
    ask: float | None = None
    thesis: str = ""
    invalidation_note: str = ""
    factors: dict[str, bool] = field(default_factory=dict)
    plan_id: str = field(default_factory=lambda: new_id("plan"))
    created_at: str = field(default_factory=utc_now_iso)

    @property
    def asset_type(self) -> str:
        return "equity" if self.strategy in EQUITY_STRATEGIES else "option"

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["asset_type"] = self.asset_type
        return d

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "TradePlan":
        def _opt_float(key: str) -> float | None:
            v = raw.get(key)
            if v is None or v == "":
                return None
            return float(v)

        def _opt_int(key: str) -> int | None:
            v = raw.get(key)
            if v is None or v == "":
                return None
            return int(float(v))

        factors_raw = raw.get("factors") or {}
        factors = {str(k): bool(v) for k, v in factors_raw.items()} if isinstance(factors_raw, dict) else {}
        return cls(
            symbol=str(raw.get("symbol", "")).strip().upper(),
            strategy=str(raw.get("strategy", "long_stock")).strip().lower(),
            account_equity=float(raw.get("account_equity") or 0.0),
            max_risk_pct=float(raw.get("max_risk_pct") if raw.get("max_risk_pct") not in (None, "") else 0.02),
            entry_price=_opt_float("entry_price"),
            stop_price=_opt_float("stop_price"),
            target_price=_opt_float("target_price"),
            shares=_opt_int("shares"),
            contracts=_opt_int("contracts"),
            strike=_opt_float("strike"),
            short_strike=_opt_float("short_strike"),
            long_strike=_opt_float("long_strike"),
            put_short_strike=_opt_float("put_short_strike"),
            put_long_strike=_opt_float("put_long_strike"),
            call_short_strike=_opt_float("call_short_strike"),
            call_long_strike=_opt_float("call_long_strike"),
            option_type=str(raw.get("option_type") or "call").strip().lower(),
            expiration=str(raw.get("expiration") or "").strip(),
            dte=_opt_int("dte"),
            premium=_opt_float("premium"),
            width=_opt_float("width"),
            bid=_opt_float("bid"),
            ask=_opt_float("ask"),
            thesis=str(raw.get("thesis") or "").strip(),
            invalidation_note=str(raw.get("invalidation_note") or "").strip(),
            factors=factors,
            plan_id=str(raw.get("plan_id") or new_id("plan")),
            created_at=str(raw.get("created_at") or utc_now_iso()),
        )


@dataclass
class GateVerdict:
    plan_id: str
    gate_status: str  # ALIGNED | CAUTION | BLOCKED
    kleene_status: str  # VERIFIED | INSUFFICIENT_FACTS
    missing_fields: list[str]
    computed_metrics: dict[str, Any]
    formula_proofs: list[dict[str, Any]]
    factor_verdicts: dict[str, dict[str, Any]]
    active_defeaters: list[str]
    steelman_counter: str
    toulmin_warrant: str
    toulmin_rebuttal: str
    recommended_debrief_query: str
    neev_mode: str
    proof_hash: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class PaperTrade:
    trade_id: str
    plan_id: str
    symbol: str
    occ_symbol: str
    asset_type: str
    strategy: str
    side: str  # buy | sell
    quantity: float
    entry_price: float
    exit_price: float | None
    planned_risk_dollars: float
    fill_source: str  # ledger | csv | alpaca_paper
    external_order_id: str
    gate_status: str  # ALIGNED | CAUTION | BLOCKED | OVERRIDDEN
    overridden: bool
    override_reason: str
    status: str  # OPEN | CLOSED
    realized_pnl: float | None
    r_multiple: float | None
    process_quadrant: str
    mistake_tags: list[str]
    plan_json: dict[str, Any]
    gate_json: dict[str, Any]
    autopsy_json: dict[str, Any]
    opened_at: str
    closed_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)
