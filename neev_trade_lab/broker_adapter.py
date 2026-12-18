"""Proof-Carrying BrokerAdapter Interface, ThinkOrSwim Multi-Leg Spread Parser & Paper-to-Live Graduation Gate."""

from __future__ import annotations

import csv
import hashlib
import io
import json
from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from typing import Any

from neev_trade_lab.alpaca_connector import AlpacaPaperConnector
from neev_trade_lab.commitment_store import CommitmentRule, evaluate_commitments
from neev_trade_lab.models import GateVerdict, PaperTrade, TradePlan, format_occ_symbol, utc_now_iso
from neev_trade_lab.paper_ledger import PaperLedgerStore


class ProofEnvelopeViolation(ValueError):
    """Raised whenever an order attempts to reach a broker venue without a valid OrderProofEnvelope."""


def _canonical_sha256(obj: dict[str, Any]) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


@dataclass
class OrderProofEnvelope:
    plan_id: str
    client_order_id: str
    mode: str  # PAPER | LIVE
    symbol: str
    strategy: str
    kleene_status: str  # VERIFIED | INSUFFICIENT_FACTS
    gate_status: str  # ALIGNED | CAUTION | BLOCKED
    gate_proof_hash: str
    falsification_predicate: str
    toulmin_warrant: str
    toulmin_rebuttal: str
    commitment_contradictions: list[dict[str, Any]] = field(default_factory=list)
    live_armed: bool = False
    sealed_at: str = field(default_factory=utc_now_iso)
    envelope_hash: str = ""

    def compute_hash(self) -> str:
        core = {
            "plan_id": self.plan_id,
            "client_order_id": self.client_order_id,
            "mode": self.mode,
            "symbol": self.symbol,
            "strategy": self.strategy,
            "kleene_status": self.kleene_status,
            "gate_status": self.gate_status,
            "gate_proof_hash": self.gate_proof_hash,
            "falsification_predicate": self.falsification_predicate,
            "commitment_contradictions": self.commitment_contradictions,
            "live_armed": self.live_armed,
        }
        return _canonical_sha256(core)[:24]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def build_proof_envelope(
    plan: TradePlan,
    verdict: GateVerdict,
    *,
    mode: str = "PAPER",
    commitments: list[CommitmentRule] | None = None,
    daily_realized_r: float = 0.0,
    live_armed: bool = False,
) -> OrderProofEnvelope:
    """Compile and cryptographically seal an OrderProofEnvelope across all logical strata."""
    norm_mode = "LIVE" if str(mode or "PAPER").strip().upper() == "LIVE" else "PAPER"
    contradictions = [
        c.to_dict()
        for c in evaluate_commitments(plan, verdict, commitments, daily_realized_r=daily_realized_r)
    ]
    idemp_seed = f"{plan.plan_id}|{plan.symbol}|{plan.strategy}|{norm_mode}".encode("utf-8")
    client_order_id = f"neev_{norm_mode.lower()}_{hashlib.sha256(idemp_seed).hexdigest()[:16]}"

    if plan.invalidation_note:
        falsification = plan.invalidation_note
    elif plan.stop_price is not None:
        falsification = f"Thesis falsified if {plan.symbol} breaches hard stop at ${plan.stop_price}."
    elif verdict.computed_metrics.get("breakeven") is not None:
        falsification = f"Thesis falsified if {plan.symbol} fails to clear breakeven ${verdict.computed_metrics['breakeven']} or hits max defined loss."
    else:
        falsification = plan.thesis or "UNSPECIFIED"

    env = OrderProofEnvelope(
        plan_id=plan.plan_id,
        client_order_id=client_order_id,
        mode=norm_mode,
        symbol=plan.symbol,
        strategy=plan.strategy,
        kleene_status=verdict.kleene_status,
        gate_status=verdict.gate_status,
        gate_proof_hash=verdict.proof_hash,
        falsification_predicate=falsification,
        toulmin_warrant=verdict.toulmin_warrant,
        toulmin_rebuttal=verdict.toulmin_rebuttal,
        commitment_contradictions=contradictions,
        live_armed=bool(live_armed),
    )
    env.envelope_hash = env.compute_hash()
    return env


class BrokerAdapter(ABC):
    """Abstract Proof-Carrying BrokerAdapter — no venue can transmit without passing verify_envelope()."""

    venue_id: str = "abstract"
    supports_live_submission: bool = False

    def __init__(self) -> None:
        self._seen_client_order_ids: set[str] = set()

    def verify_envelope(
        self,
        envelope: OrderProofEnvelope,
        *,
        allow_override: bool = False,
        override_reason: str = "",
    ) -> None:
        if not isinstance(envelope, OrderProofEnvelope):
            raise ProofEnvelopeViolation("Order rejected: missing OrderProofEnvelope.")
        if not envelope.envelope_hash or envelope.envelope_hash != envelope.compute_hash():
            raise ProofEnvelopeViolation("Order rejected: OrderProofEnvelope hash tampered or unsealed.")
        if envelope.kleene_status != "VERIFIED":
            raise ProofEnvelopeViolation(
                "Order rejected by Kleene K3 gate: INSUFFICIENT_FACTS (complete required stop/strike/sizing inputs)."
            )
        if envelope.client_order_id in self._seen_client_order_ids:
            raise ProofEnvelopeViolation(
                f"Order rejected by idempotency guard: duplicate client_order_id '{envelope.client_order_id}'."
            )
        if envelope.mode == "LIVE":
            if not envelope.live_armed:
                raise ProofEnvelopeViolation("LIVE order rejected: 2-step LIVE arming confirmation is required.")
            if not self.supports_live_submission:
                raise ProofEnvelopeViolation(
                    f"Venue '{self.venue_id}' is read-only/paper-only in v0.2 and blocks automated LIVE order routing."
                )
        if (envelope.gate_status != "ALIGNED" or envelope.commitment_contradictions) and not allow_override:
            raise ProofEnvelopeViolation(
                f"Order rejected: gate={envelope.gate_status}, commitment_contradictions={len(envelope.commitment_contradictions)}."
            )
        if allow_override and (envelope.gate_status != "ALIGNED" or envelope.commitment_contradictions) and not override_reason.strip():
            raise ProofEnvelopeViolation("Order rejected: explicit override_reason required to override gate/commitments.")

    def _record_idempotency(self, envelope: OrderProofEnvelope) -> None:
        self._seen_client_order_ids.add(envelope.client_order_id)

    @abstractmethod
    def submit_order(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        envelope: OrderProofEnvelope,
        ledger: PaperLedgerStore,
        allow_override: bool = False,
        override_reason: str = "",
    ) -> dict[str, Any]:
        """Submit a proof-verified order to the venue."""


class PaperLedgerBrokerAdapter(BrokerAdapter):
    venue_id = "paper_ledger"
    supports_live_submission = False

    def submit_order(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        envelope: OrderProofEnvelope,
        ledger: PaperLedgerStore,
        allow_override: bool = False,
        override_reason: str = "",
    ) -> dict[str, Any]:
        self.verify_envelope(envelope, allow_override=allow_override, override_reason=override_reason)
        trade = ledger.open_paper_trade(
            plan=plan,
            verdict=verdict,
            fill_source="ledger",
            overridden=allow_override or bool(envelope.commitment_contradictions),
            override_reason=override_reason,
            external_order_id=envelope.client_order_id,
        )
        self._record_idempotency(envelope)
        return {"venue": self.venue_id, "envelope": envelope.to_dict(), "trade": trade.to_dict()}


class AlpacaPaperBrokerAdapter(BrokerAdapter):
    venue_id = "alpaca_paper"
    supports_live_submission = False

    def __init__(self, connector: AlpacaPaperConnector | None = None) -> None:
        super().__init__()
        self.connector = connector or AlpacaPaperConnector()

    def submit_order(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        envelope: OrderProofEnvelope,
        ledger: PaperLedgerStore,
        allow_override: bool = False,
        override_reason: str = "",
    ) -> dict[str, Any]:
        self.verify_envelope(envelope, allow_override=allow_override, override_reason=override_reason)
        res = self.connector.submit_paper_order(
            plan=plan,
            verdict=verdict,
            ledger=ledger,
            overridden=allow_override or bool(envelope.commitment_contradictions),
            override_reason=override_reason,
        )
        self._record_idempotency(envelope)
        return {"venue": self.venue_id, "envelope": envelope.to_dict(), **res}


class ThinkOrSwimBrokerAdapter(BrokerAdapter):
    """ThinkOrSwim / Schwab adapter with multi-leg spread grouping (read-only live sync in v0.2)."""

    venue_id = "thinkorswim"
    supports_live_submission = False

    def submit_order(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        envelope: OrderProofEnvelope,
        ledger: PaperLedgerStore,
        allow_override: bool = False,
        override_reason: str = "",
    ) -> dict[str, Any]:
        self.verify_envelope(envelope, allow_override=allow_override, override_reason=override_reason)
        # In PAPER mode, records a paperMoney-style simulated ticket cleanly under the verified envelope
        trade = ledger.open_paper_trade(
            plan=plan,
            verdict=verdict,
            fill_source="csv",
            overridden=allow_override or bool(envelope.commitment_contradictions),
            override_reason=override_reason,
            external_order_id=envelope.client_order_id,
        )
        self._record_idempotency(envelope)
        return {"venue": self.venue_id, "envelope": envelope.to_dict(), "trade": trade.to_dict()}

    @staticmethod
    def parse_multileg_csv(csv_text: str) -> list[dict[str, Any]]:
        """Group simultaneous ThinkOrSwim option legs into Vertical Spreads & Iron Condors."""
        reader = csv.DictReader(io.StringIO(csv_text.strip()))
        groups: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
        singles: list[dict[str, Any]] = []

        for row in reader:
            r = {str(k or "").strip().lower(): str(v or "").strip() for k, v in row.items()}
            sym = r.get("symbol", "").upper()
            if not sym:
                continue
            otype = r.get("type", "").upper()
            is_opt = otype in ("CALL", "PUT") or bool(r.get("strike"))
            qty = abs(float((r.get("qty") or "0").replace("+", "").replace(",", "")))
            px = abs(float((r.get("net price") or r.get("price") or "0").replace("$", "").replace(",", "")))
            side = "buy" if r.get("side", "").upper().startswith("B") else "sell"
            pos = "OPEN" if "OPEN" in r.get("pos effect", "").upper() else "CLOSE"
            exp = r.get("exp", "")
            strike = float(r.get("strike") or "0") if is_opt else 0.0
            ts = r.get("exec time", "")

            leg = {
                "timestamp": ts,
                "symbol": sym,
                "asset_type": "option" if is_opt else "equity",
                "option_type": otype.lower() if is_opt else "",
                "strike": strike,
                "exp": exp,
                "side": side,
                "pos_effect": pos,
                "quantity": qty,
                "price": px,
                "occ_symbol": format_occ_symbol(sym, exp, otype or "C", strike) if is_opt and strike > 0 else "",
            }
            if is_opt:
                gkey = (ts, sym, exp, pos)
                groups.setdefault(gkey, []).append(leg)
            else:
                singles.append(
                    {
                        "strategy": "long_stock" if side == "buy" else "short_stock",
                        "symbol": sym,
                        "asset_type": "equity",
                        "side": side,
                        "pos_effect": pos,
                        "quantity": qty,
                        "net_price": px,
                        "timestamp": ts,
                        "legs": [leg],
                    }
                )

        structured: list[dict[str, Any]] = list(singles)
        for (_ts, sym, exp, pos), legs in groups.items():
            if len(legs) == 1:
                leg = legs[0]
                structured.append(
                    {
                        "strategy": "long_call" if leg["option_type"] == "call" else "long_put",
                        "symbol": sym,
                        "asset_type": "option",
                        "side": leg["side"],
                        "pos_effect": pos,
                        "quantity": leg["quantity"],
                        "net_price": leg["price"],
                        "occ_symbol": leg["occ_symbol"],
                        "exp": exp,
                        "timestamp": _ts,
                        "legs": legs,
                    }
                )
            elif len(legs) == 2 and legs[0]["option_type"] == legs[1]["option_type"]:
                buys = [l for l in legs if l["side"] == "buy"]
                sells = [l for l in legs if l["side"] == "sell"]
                if len(buys) == 1 and len(sells) == 1:
                    width = abs(buys[0]["strike"] - sells[0]["strike"])
                    # Determine debit vs credit by comparing leg prices
                    is_credit = sells[0]["price"] >= buys[0]["price"]
                    net_px = round(abs(sells[0]["price"] - buys[0]["price"]), 4)
                    structured.append(
                        {
                            "strategy": "vertical_credit_spread" if is_credit else "vertical_debit_spread",
                            "symbol": sym,
                            "asset_type": "option",
                            "option_type": legs[0]["option_type"],
                            "side": "sell" if is_credit else "buy",
                            "pos_effect": pos,
                            "quantity": min(buys[0]["quantity"], sells[0]["quantity"]),
                            "width": width,
                            "net_price": net_px,
                            "occ_symbol": sells[0]["occ_symbol"] if is_credit else buys[0]["occ_symbol"],
                            "exp": exp,
                            "timestamp": _ts,
                            "legs": legs,
                        }
                    )
                    continue
                for leg in legs:
                    structured.append({"strategy": "long_call" if leg["option_type"] == "call" else "long_put", **leg, "net_price": leg["price"], "legs": [leg]})
            elif len(legs) == 4:
                puts = [l for l in legs if l["option_type"] == "put"]
                calls = [l for l in legs if l["option_type"] == "call"]
                if len(puts) == 2 and len(calls) == 2:
                    put_w = abs(puts[0]["strike"] - puts[1]["strike"])
                    call_w = abs(calls[0]["strike"] - calls[1]["strike"])
                    net_credit = round(
                        sum(l["price"] for l in legs if l["side"] == "sell")
                        - sum(l["price"] for l in legs if l["side"] == "buy"),
                        4,
                    )
                    structured.append(
                        {
                            "strategy": "iron_condor",
                            "symbol": sym,
                            "asset_type": "option",
                            "side": "sell",
                            "pos_effect": pos,
                            "quantity": min(l["quantity"] for l in legs),
                            "width": max(put_w, call_w),
                            "net_price": abs(net_credit),
                            "occ_symbol": f"{sym}_{exp}_IC",
                            "exp": exp,
                            "timestamp": _ts,
                            "legs": legs,
                        }
                    )
                    continue
                for leg in legs:
                    structured.append({"strategy": "long_call" if leg["option_type"] == "call" else "long_put", **leg, "net_price": leg["price"], "legs": [leg]})
            else:
                for leg in legs:
                    structured.append({"strategy": "long_call" if leg["option_type"] == "call" else "long_put", **leg, "net_price": leg["price"], "legs": [leg]})
        return structured


def evaluate_graduation_gate(
    paper_trades: list[dict[str, Any]],
    live_trades: list[dict[str, Any]],
    *,
    min_aligned_paper_trades: int = 10,
    max_override_rate: float = 0.20,
) -> dict[str, Any]:
    """Paper-to-Live Graduation Gate: promote proven discipline or demote live tilt back to PAPER."""
    closed_live = [t for t in live_trades if t.get("status") == "CLOSED"]
    # Check consecutive recent PREVENTABLE_LOSS tilt in LIVE
    recent_live = sorted(closed_live, key=lambda x: str(x.get("closed_at") or x.get("closedAt") or ""), reverse=True)
    consec_live_preventable = 0
    for t in recent_live:
        quad = t.get("process_quadrant") or t.get("processQuadrant") or ""
        if quad == "PREVENTABLE_LOSS":
            consec_live_preventable += 1
        else:
            break

    if consec_live_preventable >= 2:
        return {
            "recommendation": "DEMOTE_TO_PAPER",
            "reason": f"Live tilt alert: {consec_live_preventable} consecutive PREVENTABLE_LOSS live trades detected. Drop back to PAPER until discipline resets.",
            "consecutive_live_preventable_losses": consec_live_preventable,
            "paper_progress": {"required_aligned_trades": min_aligned_paper_trades},
        }

    closed_paper = [t for t in paper_trades if t.get("status") == "CLOSED"]
    aligned_paper = [t for t in closed_paper if not t.get("overridden")]
    overridden_paper = [t for t in closed_paper if t.get("overridden")]
    override_rate = (len(overridden_paper) / len(closed_paper)) if closed_paper else 0.0
    avg_aligned_r = (
        sum(float(t.get("r_multiple") if t.get("r_multiple") is not None else (t.get("rMultiple") or 0.0)) for t in aligned_paper)
        / len(aligned_paper)
        if aligned_paper
        else 0.0
    )

    blockers: list[str] = []
    if len(aligned_paper) < min_aligned_paper_trades:
        blockers.append(f"Need {min_aligned_paper_trades - len(aligned_paper)} more closed ALIGNED paper trade(s) ({len(aligned_paper)}/{min_aligned_paper_trades}).")
    if aligned_paper and avg_aligned_r <= 0.0:
        blockers.append(f"Aligned paper avg R ({avg_aligned_r:+.2f}R) must be positive (> 0.0R) before promoting to LIVE.")
    if closed_paper and override_rate > max_override_rate:
        blockers.append(f"Paper override rate ({override_rate*100:.1f}%) exceeds <= {max_override_rate*100:.0f}% threshold.")

    ready = len(blockers) == 0
    return {
        "recommendation": "READY_FOR_LIVE" if ready else "STAY_IN_PAPER",
        "reason": (
            f"Paper discipline verified ({len(aligned_paper)} aligned trades, avg {avg_aligned_r:+.2f}R, {override_rate*100:.1f}% overrides). Ready to promote carefully to LIVE."
            if ready
            else "Continue refining in PAPER before risking live capital."
        ),
        "blockers": blockers,
        "paper_progress": {
            "closed_paper_trades": len(closed_paper),
            "aligned_paper_trades": len(aligned_paper),
            "required_aligned_trades": min_aligned_paper_trades,
            "avg_aligned_r": round(avg_aligned_r, 3),
            "override_rate_pct": round(override_rate * 100.0, 1),
        },
        "consecutive_live_preventable_losses": consec_live_preventable,
    }
