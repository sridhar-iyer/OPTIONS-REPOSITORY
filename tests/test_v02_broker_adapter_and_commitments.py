"""Tests for v0.2 Proof-Carrying BrokerAdapter, Lorenzen Commitment Store, ToS Multi-Leg Parser & Graduation Gate."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from neev_trade_lab.alpaca_connector import AlpacaPaperConnector
from neev_trade_lab.broker_adapter import (
    AlpacaPaperBrokerAdapter,
    PaperLedgerBrokerAdapter,
    ProofEnvelopeViolation,
    ThinkOrSwimBrokerAdapter,
    build_proof_envelope,
    evaluate_graduation_gate,
)
from neev_trade_lab.commitment_store import default_commitments, evaluate_commitments
from neev_trade_lab.models import TradePlan
from neev_trade_lab.neev_client import NeevKernelClient
from neev_trade_lab.paper_ledger import PaperLedgerStore
from neev_trade_lab.pre_trade_gate import evaluate_pre_trade_plan


def _offline_client() -> NeevKernelClient:
    return NeevKernelClient(base_url="http://127.0.0.1:1", timeout_sec=0.2, allow_offline_fallback=True)


class TestV02ProofCarryingBrokerAdapter(unittest.TestCase):
    def test_proof_envelope_enforces_hash_kleene_idempotency_and_live_lock(self) -> None:
        client = _offline_client()
        plan = TradePlan(
            symbol="AAPL",
            strategy="long_stock",
            account_equity=50000.0,
            max_risk_pct=0.02,
            entry_price=195.0,
            stop_price=189.0,
            target_price=210.0,
            thesis="Clean breakout with hard stop at 189.",
        )
        verdict = evaluate_pre_trade_plan(plan, client)
        env = build_proof_envelope(plan, verdict, mode="PAPER")

        with tempfile.TemporaryDirectory() as td:
            ledger = PaperLedgerStore(Path(td) / "v02.db")
            adapter = PaperLedgerBrokerAdapter()

            # 1. Valid sealed envelope succeeds
            res = adapter.submit_order(plan=plan, verdict=verdict, envelope=env, ledger=ledger)
            self.assertEqual(res["venue"], "paper_ledger")
            self.assertEqual(res["trade"]["external_order_id"], env.client_order_id)

            # 2. Duplicate client_order_id rejected by idempotency guard
            with self.assertRaises(ProofEnvelopeViolation):
                adapter.submit_order(plan=plan, verdict=verdict, envelope=env, ledger=ledger)

            # 3. Tampered envelope hash rejected
            env_tampered = build_proof_envelope(
                TradePlan(
                    symbol="MSFT",
                    strategy="long_stock",
                    account_equity=50000.0,
                    entry_price=400.0,
                    stop_price=390.0,
                    target_price=425.0,
                    thesis="Breakout",
                ),
                verdict,
                mode="PAPER",
            )
            env_tampered.symbol = "TSLA"  # tamper post-seal
            with self.assertRaises(ProofEnvelopeViolation):
                adapter.verify_envelope(env_tampered)

            # 4. Kleene K3 INSUFFICIENT_FACTS rejected pre-wire
            bad_plan = TradePlan(symbol="TSLA", strategy="long_stock", account_equity=50000.0, entry_price=250.0, stop_price=None, target_price=280.0, thesis="No stop")
            bad_v = evaluate_pre_trade_plan(bad_plan, client)
            bad_env = build_proof_envelope(bad_plan, bad_v, mode="PAPER")
            with self.assertRaises(ProofEnvelopeViolation):
                adapter.submit_order(plan=bad_plan, verdict=bad_v, envelope=bad_env, ledger=ledger, allow_override=True, override_reason="trying to bypass Kleene")

            # 5. Unarmed LIVE order rejected; armed LIVE order blocked on paper-only venue
            live_unarmed = build_proof_envelope(plan, verdict, mode="LIVE", live_armed=False)
            with self.assertRaises(ProofEnvelopeViolation):
                adapter.verify_envelope(live_unarmed)
            live_armed = build_proof_envelope(plan, verdict, mode="LIVE", live_armed=True)
            with self.assertRaises(ProofEnvelopeViolation):
                adapter.verify_envelope(live_armed)

    def test_lorenzen_commitment_store_contradictions_and_killswitch(self) -> None:
        client = _offline_client()
        plan = TradePlan(
            symbol="NVDA",
            strategy="long_call",
            account_equity=50000.0,
            contracts=2,
            strike=140.0,
            premium=4.5,
            dte=3,
            thesis="Earnings play",
            factors={"pre_event_iv_crush_exposure": True, "sufficient_dte_exit_buffer": False},
        )
        verdict = evaluate_pre_trade_plan(plan, client)
        contradictions = evaluate_commitments(plan, verdict, default_commitments(), daily_realized_r=-2.5)
        keys = {c.commitment_key for c in contradictions}
        self.assertIn("no_pre_event_iv_crush", keys)
        self.assertIn("daily_max_loss_2r_killswitch", keys)

        # AlpacaPaperBrokerAdapter blocks submission if commitment contradictions are not explicitly overridden
        env = build_proof_envelope(plan, verdict, mode="PAPER", daily_realized_r=-2.5)
        mock_alpaca = AlpacaPaperConnector(transport=lambda m, p, b: {"id": "alp_v02_1", "status": "accepted", "limit_price": "4.50"})
        alp_adapter = AlpacaPaperBrokerAdapter(connector=mock_alpaca)
        with tempfile.TemporaryDirectory() as td:
            ledger = PaperLedgerStore(Path(td) / "alp.db")
            with self.assertRaises(ProofEnvelopeViolation):
                alp_adapter.submit_order(plan=plan, verdict=verdict, envelope=env, ledger=ledger, allow_override=False)

    def test_thinkorswim_multileg_spread_and_iron_condor_grouping(self) -> None:
        raw = (REPO_ROOT / "sample_data" / "sample_thinkorswim_multileg.csv").read_text(encoding="utf-8")
        grouped = ThinkOrSwimBrokerAdapter.parse_multileg_csv(raw)
        strategies = [g["strategy"] for g in grouped]
        self.assertIn("vertical_credit_spread", strategies)
        self.assertIn("iron_condor", strategies)
        ic = next(g for g in grouped if g["strategy"] == "iron_condor")
        self.assertEqual(ic["symbol"], "QQQ")
        self.assertAlmostEqual(ic["width"], 5.0, places=2)
        self.assertAlmostEqual(ic["net_price"], 1.9, places=2)  # (2.05 + 1.95) - (1.10 + 1.00)

    def test_paper_to_live_graduation_and_live_tilt_demotion(self) -> None:
        # 1. Not enough paper trades -> STAY_IN_PAPER
        g1 = evaluate_graduation_gate(
            paper_trades=[{"status": "CLOSED", "overridden": False, "r_multiple": 1.5}],
            live_trades=[],
        )
        self.assertEqual(g1["recommendation"], "STAY_IN_PAPER")

        # 2. 10 aligned positive-R paper trades -> READY_FOR_LIVE
        good_paper = [{"status": "CLOSED", "overridden": False, "r_multiple": 1.2} for _ in range(10)]
        g2 = evaluate_graduation_gate(paper_trades=good_paper, live_trades=[])
        self.assertEqual(g2["recommendation"], "READY_FOR_LIVE")

        # 3. Two consecutive PREVENTABLE_LOSS live trades -> DEMOTE_TO_PAPER
        tilt_live = [
            {"status": "CLOSED", "overridden": True, "process_quadrant": "PREVENTABLE_LOSS", "closed_at": "2026-12-18T14:00:00Z"},
            {"status": "CLOSED", "overridden": True, "process_quadrant": "PREVENTABLE_LOSS", "closed_at": "2026-12-18T15:00:00Z"},
        ]
        g3 = evaluate_graduation_gate(paper_trades=good_paper, live_trades=tilt_live)
        self.assertEqual(g3["recommendation"], "DEMOTE_TO_PAPER")


if __name__ == "__main__":
    unittest.main()
