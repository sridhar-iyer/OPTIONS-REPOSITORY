"""Engine 1: SQLite-backed Paper Ledger supporting Equities and Single/Multi-Leg Options."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from neev_trade_lab.models import (
    EQUITY_STRATEGIES,
    GateVerdict,
    PaperTrade,
    TradePlan,
    format_occ_symbol,
    new_id,
    utc_now_iso,
)


CREDIT_OPTION_STRATEGIES = ("vertical_credit_spread", "covered_call", "iron_condor")


def compute_realized_pnl(
    *,
    strategy: str,
    side: str,
    quantity: float,
    entry_price: float,
    exit_price: float,
) -> float:
    """Exact realized dollar P&L for equity (1x) or options (100x) structures."""
    is_equity = strategy in EQUITY_STRATEGIES
    mult = 1.0 if is_equity else 100.0
    if is_equity:
        diff = (exit_price - entry_price) if side == "buy" else (entry_price - exit_price)
        return round(diff * quantity * mult, 2)
    # Options: credit strategies profit when closing debit < opening credit
    if strategy in CREDIT_OPTION_STRATEGIES or side == "sell":
        return round((entry_price - exit_price) * quantity * mult, 2)
    return round((exit_price - entry_price) * quantity * mult, 2)


class PaperLedgerStore:
    """Thread-safe SQLite store for pre-trade plans, paper trades, and post-trade autopsies."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS plans (
                    plan_id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    strategy TEXT NOT NULL,
                    gate_status TEXT NOT NULL,
                    plan_json TEXT NOT NULL,
                    gate_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS trades (
                    trade_id TEXT PRIMARY KEY,
                    plan_id TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    occ_symbol TEXT NOT NULL,
                    asset_type TEXT NOT NULL,
                    strategy TEXT NOT NULL,
                    side TEXT NOT NULL,
                    quantity REAL NOT NULL,
                    entry_price REAL NOT NULL,
                    exit_price REAL,
                    planned_risk_dollars REAL NOT NULL,
                    fill_source TEXT NOT NULL,
                    external_order_id TEXT NOT NULL,
                    gate_status TEXT NOT NULL,
                    overridden INTEGER NOT NULL,
                    override_reason TEXT NOT NULL,
                    status TEXT NOT NULL,
                    realized_pnl REAL,
                    r_multiple REAL,
                    process_quadrant TEXT NOT NULL,
                    mistake_tags_json TEXT NOT NULL,
                    plan_json TEXT NOT NULL,
                    gate_json TEXT NOT NULL,
                    autopsy_json TEXT NOT NULL,
                    opened_at TEXT NOT NULL,
                    closed_at TEXT
                );
                """
            )

    def save_plan(self, plan: TradePlan, verdict: GateVerdict) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO plans
                (plan_id, symbol, strategy, gate_status, plan_json, gate_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    plan.plan_id,
                    plan.symbol,
                    plan.strategy,
                    verdict.gate_status,
                    json.dumps(plan.to_dict()),
                    json.dumps(verdict.to_dict()),
                    plan.created_at,
                ),
            )

    def get_plan(self, plan_id: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT plan_json, gate_json FROM plans WHERE plan_id = ?", (plan_id,)).fetchone()
            if not row:
                return None
            return json.loads(row["plan_json"]), json.loads(row["gate_json"])

    def find_latest_plan_for_symbol(self, symbol: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT plan_json, gate_json FROM plans WHERE symbol = ? ORDER BY created_at DESC LIMIT 1",
                (symbol.upper(),),
            ).fetchone()
            if not row:
                return None
            return json.loads(row["plan_json"]), json.loads(row["gate_json"])

    def open_paper_trade(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        fill_source: str = "ledger",
        overridden: bool = False,
        override_reason: str = "",
        entry_price_override: float | None = None,
        quantity_override: float | None = None,
        external_order_id: str = "",
        opened_at: str | None = None,
    ) -> PaperTrade:
        self.save_plan(plan, verdict)
        is_override = overridden or verdict.gate_status in ("BLOCKED", "CAUTION")
        effective_gate = "OVERRIDDEN" if (is_override and verdict.gate_status != "ALIGNED") else verdict.gate_status

        if plan.asset_type == "equity":
            qty = float(
                quantity_override
                or plan.shares
                or verdict.computed_metrics.get("planned_shares")
                or verdict.computed_metrics.get("recommended_max_shares")
                or 1
            )
            entry_px = float(entry_price_override if entry_price_override is not None else (plan.entry_price or 0.0))
            side = "sell" if plan.strategy == "short_stock" else "buy"
            occ_sym = ""
        else:
            qty = float(quantity_override or plan.contracts or verdict.computed_metrics.get("contracts") or 1)
            entry_px = float(entry_price_override if entry_price_override is not None else (plan.premium or 0.0))
            side = "sell" if plan.strategy in CREDIT_OPTION_STRATEGIES else "buy"
            strike_ref = plan.strike or plan.short_strike or plan.long_strike or plan.call_short_strike or 0.0
            right = "P" if ("put" in plan.strategy or plan.option_type == "put") else "C"
            occ_sym = format_occ_symbol(plan.symbol, plan.expiration or "2027-01-15", right, strike_ref) if strike_ref > 0 else ""

        planned_risk = float(
            verdict.computed_metrics.get("planned_risk_dollars")
            or verdict.computed_metrics.get("max_loss_dollars")
            or verdict.computed_metrics.get("max_risk_budget_dollars")
            or 100.0
        )

        trade = PaperTrade(
            trade_id=new_id("trd"),
            plan_id=plan.plan_id,
            symbol=plan.symbol,
            occ_symbol=occ_sym,
            asset_type=plan.asset_type,
            strategy=plan.strategy,
            side=side,
            quantity=qty,
            entry_price=round(entry_px, 4),
            exit_price=None,
            planned_risk_dollars=round(planned_risk, 2),
            fill_source=fill_source,
            external_order_id=external_order_id,
            gate_status=effective_gate,
            overridden=bool(effective_gate == "OVERRIDDEN"),
            override_reason=override_reason.strip(),
            status="OPEN",
            realized_pnl=None,
            r_multiple=None,
            process_quadrant="",
            mistake_tags=list(verdict.active_defeaters) if effective_gate == "OVERRIDDEN" else [],
            plan_json=plan.to_dict(),
            gate_json=verdict.to_dict(),
            autopsy_json={},
            opened_at=opened_at or utc_now_iso(),
            closed_at=None,
        )
        self._insert_trade(trade)
        return trade

    def _insert_trade(self, trade: PaperTrade) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO trades (
                    trade_id, plan_id, symbol, occ_symbol, asset_type, strategy, side, quantity,
                    entry_price, exit_price, planned_risk_dollars, fill_source, external_order_id,
                    gate_status, overridden, override_reason, status, realized_pnl, r_multiple,
                    process_quadrant, mistake_tags_json, plan_json, gate_json, autopsy_json,
                    opened_at, closed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    trade.trade_id,
                    trade.plan_id,
                    trade.symbol,
                    trade.occ_symbol,
                    trade.asset_type,
                    trade.strategy,
                    trade.side,
                    trade.quantity,
                    trade.entry_price,
                    trade.exit_price,
                    trade.planned_risk_dollars,
                    trade.fill_source,
                    trade.external_order_id,
                    trade.gate_status,
                    1 if trade.overridden else 0,
                    trade.override_reason,
                    trade.status,
                    trade.realized_pnl,
                    trade.r_multiple,
                    trade.process_quadrant,
                    json.dumps(trade.mistake_tags),
                    json.dumps(trade.plan_json),
                    json.dumps(trade.gate_json),
                    json.dumps(trade.autopsy_json),
                    trade.opened_at,
                    trade.closed_at,
                ),
            )

    def record_unplanned_trade(
        self,
        *,
        symbol: str,
        asset_type: str,
        strategy: str,
        side: str,
        quantity: float,
        entry_price: float,
        exit_price: float | None,
        fill_source: str,
        external_order_id: str = "",
        occ_symbol: str = "",
        planned_risk_dollars: float | None = None,
        opened_at: str | None = None,
        closed_at: str | None = None,
        notes: str = "",
    ) -> PaperTrade:
        """Record an imported CSV/Alpaca trade that had no logged Pre-Trade Plan (flagged OVERRIDDEN)."""
        mult = 1.0 if asset_type == "equity" else 100.0
        est_risk = float(planned_risk_dollars or max(50.0, round(entry_price * quantity * mult * 0.05, 2)))
        realized = None
        r_mult = None
        status = "OPEN"
        if exit_price is not None:
            realized = compute_realized_pnl(
                strategy=strategy,
                side=side,
                quantity=quantity,
                entry_price=entry_price,
                exit_price=exit_price,
            )
            r_mult = round(realized / est_risk, 3) if est_risk > 0 else 0.0
            status = "CLOSED"
        trade = PaperTrade(
            trade_id=new_id("trd"),
            plan_id="",
            symbol=symbol.upper(),
            occ_symbol=occ_symbol,
            asset_type=asset_type,
            strategy=strategy,
            side=side,
            quantity=quantity,
            entry_price=round(entry_price, 4),
            exit_price=round(exit_price, 4) if exit_price is not None else None,
            planned_risk_dollars=round(est_risk, 2),
            fill_source=fill_source,
            external_order_id=external_order_id,
            gate_status="OVERRIDDEN",
            overridden=True,
            override_reason=notes or "Imported without a prior Neev Pre-Trade Plan (unplanned entry).",
            status=status,
            realized_pnl=realized,
            r_multiple=r_mult,
            process_quadrant="",
            mistake_tags=["unplanned_no_pre_trade_gate"],
            plan_json={},
            gate_json={},
            autopsy_json={},
            opened_at=opened_at or utc_now_iso(),
            closed_at=closed_at if status == "CLOSED" else None,
        )
        self._insert_trade(trade)
        return trade

    def close_paper_trade(
        self,
        trade_id: str,
        *,
        exit_price: float,
        closed_at: str | None = None,
    ) -> PaperTrade:
        trade = self.get_trade(trade_id)
        if trade is None:
            raise KeyError(f"Trade not found: {trade_id}")
        realized = compute_realized_pnl(
            strategy=trade.strategy,
            side=trade.side,
            quantity=trade.quantity,
            entry_price=trade.entry_price,
            exit_price=exit_price,
        )
        r_mult = round(realized / trade.planned_risk_dollars, 3) if trade.planned_risk_dollars > 0 else 0.0
        ts = closed_at or utc_now_iso()
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE trades
                SET exit_price = ?, status = 'CLOSED', realized_pnl = ?, r_multiple = ?, closed_at = ?
                WHERE trade_id = ?
                """,
                (round(exit_price, 4), realized, r_mult, ts, trade_id),
            )
        updated = self.get_trade(trade_id)
        assert updated is not None
        return updated

    def update_autopsy(
        self,
        trade_id: str,
        *,
        process_quadrant: str,
        mistake_tags: list[str],
        autopsy_json: dict[str, Any],
    ) -> PaperTrade:
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE trades
                SET process_quadrant = ?, mistake_tags_json = ?, autopsy_json = ?
                WHERE trade_id = ?
                """,
                (process_quadrant, json.dumps(mistake_tags), json.dumps(autopsy_json), trade_id),
            )
        updated = self.get_trade(trade_id)
        assert updated is not None
        return updated

    def _row_to_trade(self, row: sqlite3.Row) -> PaperTrade:
        return PaperTrade(
            trade_id=row["trade_id"],
            plan_id=row["plan_id"],
            symbol=row["symbol"],
            occ_symbol=row["occ_symbol"],
            asset_type=row["asset_type"],
            strategy=row["strategy"],
            side=row["side"],
            quantity=float(row["quantity"]),
            entry_price=float(row["entry_price"]),
            exit_price=float(row["exit_price"]) if row["exit_price"] is not None else None,
            planned_risk_dollars=float(row["planned_risk_dollars"]),
            fill_source=row["fill_source"],
            external_order_id=row["external_order_id"],
            gate_status=row["gate_status"],
            overridden=bool(row["overridden"]),
            override_reason=row["override_reason"],
            status=row["status"],
            realized_pnl=float(row["realized_pnl"]) if row["realized_pnl"] is not None else None,
            r_multiple=float(row["r_multiple"]) if row["r_multiple"] is not None else None,
            process_quadrant=row["process_quadrant"],
            mistake_tags=json.loads(row["mistake_tags_json"] or "[]"),
            plan_json=json.loads(row["plan_json"] or "{}"),
            gate_json=json.loads(row["gate_json"] or "{}"),
            autopsy_json=json.loads(row["autopsy_json"] or "{}"),
            opened_at=row["opened_at"],
            closed_at=row["closed_at"],
        )

    def get_trade(self, trade_id: str) -> PaperTrade | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM trades WHERE trade_id = ?", (trade_id,)).fetchone()
            return self._row_to_trade(row) if row else None

    def find_by_external_id(self, external_order_id: str) -> PaperTrade | None:
        if not external_order_id:
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM trades WHERE external_order_id = ? LIMIT 1", (external_order_id,)
            ).fetchone()
            return self._row_to_trade(row) if row else None

    def list_trades(self, status: str | None = None) -> list[PaperTrade]:
        with self._connect() as conn:
            if status:
                rows = conn.execute(
                    "SELECT * FROM trades WHERE status = ? ORDER BY opened_at DESC", (status.upper(),)
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM trades ORDER BY opened_at DESC").fetchall()
            return [self._row_to_trade(r) for r in rows]
