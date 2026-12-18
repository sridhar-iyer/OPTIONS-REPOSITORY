"""Comprehensive unit and live HTTP-to-HTTP integration tests for Neev Trade Lab."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from neev_trade_lab.alpaca_connector import AlpacaPaperConnector, validate_paper_only_url
from neev_trade_lab.autopsy_engine import compute_scoreboard, run_post_trade_autopsy
from neev_trade_lab.csv_importer import import_csv_into_ledger, parse_broker_csv
from neev_trade_lab.models import TradePlan, format_occ_symbol
from neev_trade_lab.neev_client import NeevKernelClient
from neev_trade_lab.paper_ledger import PaperLedgerStore, compute_realized_pnl
from neev_trade_lab.pre_trade_gate import evaluate_pre_trade_plan
from neev_trade_lab.server import TradeLabApp, create_server


def _offline_client() -> NeevKernelClient:
    return NeevKernelClient(base_url="http://127.0.0.1:1", timeout_sec=0.2, allow_offline_fallback=True)


class TestPreTradeGateEquitiesAndOptions(unittest.TestCase):
    def test_clean_equity_swing_aligned(self) -> None:
        plan = TradePlan(
            symbol="AAPL",
            strategy="long_stock",
            account_equity=50000.0,
            max_risk_pct=0.02,
            entry_price=195.0,
            stop_price=189.0,
            target_price=210.0,
            thesis="Breakout above 50d pivot with strict 189 stop.",
        )
        v = evaluate_pre_trade_plan(plan, _offline_client())
        self.assertEqual(v.gate_status, "ALIGNED")
        self.assertEqual(v.kleene_status, "VERIFIED")
        self.assertEqual(v.computed_metrics["recommended_max_shares"], 166)
        self.assertAlmostEqual(v.computed_metrics["reward_to_risk"], 2.5, places=3)
        self.assertTrue(v.steelman_counter)
        self.assertTrue(v.proof_hash)

    def test_missing_stop_triggers_kleene_k3_block(self) -> None:
        plan = TradePlan(
            symbol="TSLA",
            strategy="long_stock",
            account_equity=50000.0,
            entry_price=250.0,
            stop_price=None,
            target_price=280.0,
            thesis="Momentum looks hot.",
        )
        v = evaluate_pre_trade_plan(plan, _offline_client())
        self.assertEqual(v.kleene_status, "INSUFFICIENT_FACTS")
        self.assertEqual(v.gate_status, "BLOCKED")
        self.assertIn("stop_price", v.missing_fields)

    def test_all_six_options_strategies_exact_math_and_gates(self) -> None:
        client = _offline_client()

        # 1. Long Call with pre-event IV crush defeater -> CAUTION
        lc = TradePlan(
            symbol="NVDA",
            strategy="long_call",
            account_equity=50000.0,
            contracts=2,
            strike=140.0,
            premium=4.5,
            dte=4,
            thesis="Earnings play",
            factors={"pre_event_iv_crush_exposure": True, "sufficient_dte_exit_buffer": False},
        )
        v_lc = evaluate_pre_trade_plan(lc, client)
        self.assertEqual(v_lc.gate_status, "CAUTION")
        self.assertAlmostEqual(v_lc.computed_metrics["breakeven"], 144.5, places=4)
        self.assertAlmostEqual(v_lc.computed_metrics["max_loss_dollars"], 900.0, places=2)
        self.assertIn("pre_event_iv_crush_exposure", v_lc.active_defeaters)

        # 2. Long Put aligned
        lp = TradePlan(
            symbol="SPY",
            strategy="long_put",
            account_equity=50000.0,
            contracts=1,
            strike=580.0,
            premium=5.0,
            dte=35,
            thesis="Portfolio hedge",
        )
        v_lp = evaluate_pre_trade_plan(lp, client)
        self.assertEqual(v_lp.gate_status, "ALIGNED")
        self.assertAlmostEqual(v_lp.computed_metrics["breakeven"], 575.0, places=4)

        # 3. Vertical Debit Spread
        vds = TradePlan(
            symbol="MSFT",
            strategy="vertical_debit_spread",
            account_equity=50000.0,
            contracts=2,
            long_strike=420.0,
            short_strike=425.0,
            premium=2.0,
            dte=30,
            thesis="Bull call debit spread",
        )
        v_vds = evaluate_pre_trade_plan(vds, client)
        self.assertEqual(v_vds.gate_status, "ALIGNED")
        self.assertAlmostEqual(v_vds.computed_metrics["reward_to_risk"], 1.5, places=3)
        self.assertAlmostEqual(v_vds.computed_metrics["max_profit_dollars"], 600.0, places=2)

        # 4. Vertical Credit Spread
        vcs = TradePlan(
            symbol="SPY",
            strategy="vertical_credit_spread",
            account_equity=50000.0,
            contracts=2,
            width=5.0,
            premium=1.5,
            dte=35,
            thesis="OTM put credit spread",
        )
        v_vcs = evaluate_pre_trade_plan(vcs, client)
        self.assertEqual(v_vcs.gate_status, "ALIGNED")
        self.assertAlmostEqual(v_vcs.computed_metrics["max_loss_dollars"], 700.0, places=2)
        self.assertAlmostEqual(v_vcs.computed_metrics["max_profit_dollars"], 300.0, places=2)

        # 5. Covered Call
        cc = TradePlan(
            symbol="AAPL",
            strategy="covered_call",
            account_equity=100000.0,
            max_risk_pct=0.02,
            entry_price=100.0,
            stop_price=90.0,
            strike=105.0,
            premium=2.5,
            shares=100,
            dte=30,
            thesis="Covered call overlay with 90 stop",
        )
        v_cc = evaluate_pre_trade_plan(cc, client)
        self.assertEqual(v_cc.gate_status, "ALIGNED")
        self.assertAlmostEqual(v_cc.computed_metrics["static_yield_pct"], 2.5, places=3)
        self.assertAlmostEqual(v_cc.computed_metrics["breakeven"], 97.5, places=3)

        # 6. Iron Condor with short-DTE pin risk -> BLOCKED (PROHIBITED)
        ic = TradePlan(
            symbol="QQQ",
            strategy="iron_condor",
            account_equity=50000.0,
            contracts=2,
            width=5.0,
            premium=1.8,
            dte=1,
            thesis="0/1-DTE condor",
        )
        v_ic = evaluate_pre_trade_plan(ic, client)
        self.assertEqual(v_ic.gate_status, "BLOCKED")
        self.assertIn("short_dte_pin_assignment_hazard", v_ic.active_defeaters)


class TestFillEnginesAndAutopsy(unittest.TestCase):
    def test_alpaca_hard_blocks_live_url_and_handles_mleg_options(self) -> None:
        with self.assertRaises(ValueError):
            validate_paper_only_url("https://api.alpaca.markets")
        with self.assertRaises(ValueError):
            AlpacaPaperConnector(base_url="https://api.alpaca.markets")

        recorded: list[tuple[str, str, Any]] = []

        def mock_transport(method: str, path: str, body: dict[str, Any] | None) -> Any:
            recorded.append((method, path, body))
            if method == "POST" and path == "/v2/orders":
                return {"id": "alp_ord_001", "status": "accepted", "limit_price": "1.50"}
            if method == "GET" and path.startswith("/v2/orders"):
                return [
                    {
                        "id": "alp_close_002",
                        "status": "filled",
                        "symbol": "SPY270115P00580000",
                        "asset_class": "us_option",
                        "side": "buy",
                        "filled_qty": "2",
                        "filled_avg_price": "0.50",
                        "filled_at": "2026-12-17T19:00:00Z",
                    },
                    {
                        "id": "alp_impulse_003",
                        "status": "filled",
                        "symbol": "TSLA",
                        "asset_class": "us_equity",
                        "side": "buy",
                        "filled_qty": "10",
                        "filled_avg_price": "260.00",
                        "filled_at": "2026-12-17T19:05:00Z",
                    },
                ]
            return {}

        with tempfile.TemporaryDirectory() as td:
            ledger = PaperLedgerStore(Path(td) / "test.db")
            alpaca = AlpacaPaperConnector(transport=mock_transport)
            plan = TradePlan(
                symbol="SPY",
                strategy="vertical_credit_spread",
                account_equity=50000.0,
                contracts=2,
                short_strike=580.0,
                long_strike=575.0,
                option_type="put",
                expiration="2027-01-15",
                width=5.0,
                premium=1.50,
                dte=35,
                thesis="Liquid SPY credit spread",
            )
            verdict = evaluate_pre_trade_plan(plan, _offline_client())
            submitted = alpaca.submit_paper_order(plan=plan, verdict=verdict, ledger=ledger)
            self.assertEqual(submitted["order_payload"]["order_class"], "mleg")
            self.assertEqual(len(submitted["order_payload"]["legs"]), 2)
            self.assertEqual(submitted["trade"]["fill_source"], "alpaca_paper")

            sync_res = alpaca.sync_fills_into_ledger(ledger)
            self.assertEqual(sync_res["closed_matches"], 1)
            self.assertEqual(sync_res["unplanned_flagged"], 1)

            closed = ledger.get_trade(submitted["trade"]["trade_id"])
            assert closed is not None
            self.assertEqual(closed.status, "CLOSED")
            self.assertAlmostEqual(closed.realized_pnl or 0.0, 200.0, places=2)  # (1.50 - 0.50) * 2 * 100

    def test_all_broker_csv_importers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ledger = PaperLedgerStore(Path(td) / "csv.db")
            for fname, expected_broker in [
                ("sample_thinkorswim.csv", "thinkorswim"),
                ("sample_ibkr.csv", "ibkr"),
                ("sample_tastytrade.csv", "tastytrade"),
            ]:
                text = (REPO_ROOT / "sample_data" / fname).read_text(encoding="utf-8")
                res = import_csv_into_ledger(text, ledger)
                self.assertEqual(res["detected_broker"], expected_broker)
                self.assertGreaterEqual(res["imported_trades_count"], 1)

            # Robinhood + Generic checks
            rh_csv = (
                "Activity Date,Instrument,Trans Code,Quantity,Price,Amount\n"
                "2026-12-10,AAPL,Buy,10,$190.00,-1900\n"
                "2026-12-12,AAPL,Sell,10,$198.00,1980\n"
            )
            broker, fills = parse_broker_csv(rh_csv)
            self.assertEqual(broker, "robinhood")
            self.assertEqual(len(fills), 2)

            gen_csv = (
                "symbol,strategy,side,quantity,entry_price,exit_price,planned_risk_dollars\n"
                "QQQ,long_call,buy,1,4.00,6.00,400\n"
            )
            gen_res = import_csv_into_ledger(gen_csv, ledger)
            self.assertEqual(gen_res["detected_broker"], "generic")
            self.assertAlmostEqual(gen_res["trades"][0]["realized_pnl"], 200.0, places=2)

    def test_2x2_process_matrix_and_aligned_vs_overridden_scoreboard(self) -> None:
        client = _offline_client()
        with tempfile.TemporaryDirectory() as td:
            ledger = PaperLedgerStore(Path(td) / "score.db")

            # 1. DISCIPLINED_WIN
            p1 = TradePlan(symbol="AAPL", strategy="long_stock", account_equity=50000, entry_price=100, stop_price=95, target_price=115, shares=100, thesis="Clean breakout")
            v1 = evaluate_pre_trade_plan(p1, client)
            t1 = ledger.open_paper_trade(plan=p1, verdict=v1)
            ledger.close_paper_trade(t1.trade_id, exit_price=110)
            a1 = run_post_trade_autopsy(t1.trade_id, ledger, client)
            self.assertEqual(a1["autopsy"]["process_quadrant"], "DISCIPLINED_WIN")

            # 2. GOOD_PROCESS_LOSS
            p2 = TradePlan(symbol="MSFT", strategy="long_stock", account_equity=50000, entry_price=200, stop_price=195, target_price=215, shares=100, thesis="Clean pullback")
            v2 = evaluate_pre_trade_plan(p2, client)
            t2 = ledger.open_paper_trade(plan=p2, verdict=v2)
            ledger.close_paper_trade(t2.trade_id, exit_price=195)
            a2 = run_post_trade_autopsy(t2.trade_id, ledger, client)
            self.assertEqual(a2["autopsy"]["process_quadrant"], "GOOD_PROCESS_LOSS")

            # 3. LUCKY_BAD_HABIT (Overrode IV crush warning, still made money!)
            p3 = TradePlan(symbol="NVDA", strategy="long_call", account_equity=50000, contracts=1, strike=140, premium=4.0, dte=3, thesis="Earnings gamble", factors={"pre_event_iv_crush_exposure": True, "sufficient_dte_exit_buffer": False})
            v3 = evaluate_pre_trade_plan(p3, client)
            t3 = ledger.open_paper_trade(plan=p3, verdict=v3, overridden=True, override_reason="Testing override")
            ledger.close_paper_trade(t3.trade_id, exit_price=5.5)
            a3 = run_post_trade_autopsy(t3.trade_id, ledger, client)
            self.assertEqual(a3["autopsy"]["process_quadrant"], "LUCKY_BAD_HABIT")

            # 4. PREVENTABLE_LOSS (Overrode IV crush warning and lost)
            t4 = ledger.open_paper_trade(plan=p3, verdict=v3, overridden=True, override_reason="Repeated override")
            ledger.close_paper_trade(t4.trade_id, exit_price=1.0)
            a4 = run_post_trade_autopsy(t4.trade_id, ledger, client)
            self.assertEqual(a4["autopsy"]["process_quadrant"], "PREVENTABLE_LOSS")

            sb = compute_scoreboard(ledger, client)
            self.assertEqual(sb["process_matrix"], {
                "DISCIPLINED_WIN": 1,
                "GOOD_PROCESS_LOSS": 1,
                "LUCKY_BAD_HABIT": 1,
                "PREVENTABLE_LOSS": 1,
            })
            self.assertGreater(sb["aligned_bucket"]["net_pnl"], sb["overridden_bucket"]["net_pnl"])
            self.assertAlmostEqual(sb["preventable_loss_dollars"], 300.0, places=2)
            self.assertEqual(format_occ_symbol("AAPL", "2027-01-15", "C", 195.0), "AAPL270115C00195000")
            self.assertAlmostEqual(compute_realized_pnl(strategy="short_stock", side="sell", quantity=50, entry_price=100, exit_price=92), 400.0)


class TestLiveHTTPIntegrationWithNeevDirector(unittest.TestCase):
    def test_live_http_roundtrip_with_real_neev_director_kernel(self) -> None:
        neev_root = REPO_ROOT.parent / "neev-director"
        if not (neev_root / "scripts" / "serve_testbed.py").is_file():
            self.skipTest("Sibling neev-director repo not found")
        if str(neev_root) not in sys.path:
            sys.path.insert(0, str(neev_root))
        try:
            from http.server import ThreadingHTTPServer
            from scripts.serve_testbed import TestBedHandler
        except Exception as exc:
            self.skipTest(f"neev-director runtime deps unavailable in this interpreter: {exc}")

        neev_srv = ThreadingHTTPServer(("127.0.0.1", 0), TestBedHandler)
        neev_port = neev_srv.server_address[1]
        neev_thr = threading.Thread(target=neev_srv.serve_forever, daemon=True)
        neev_thr.start()

        with tempfile.TemporaryDirectory() as td:
            app = TradeLabApp(
                db_path=Path(td) / "live_e2e.db",
                neev_client=NeevKernelClient(
                    base_url=f"http://127.0.0.1:{neev_port}",
                    timeout_sec=10.0,
                    allow_offline_fallback=False,
                ),
            )
            lab_srv = create_server(host="127.0.0.1", port=0, app=app)
            lab_port = lab_srv.server_address[1]
            lab_thr = threading.Thread(target=lab_srv.serve_forever, daemon=True)
            lab_thr.start()

            def _req(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
                data = json.dumps(body).encode("utf-8") if body is not None else None
                req = urllib.request.Request(
                    f"http://127.0.0.1:{lab_port}{path}",
                    data=data,
                    headers={"Content-Type": "application/json"},
                    method=method,
                )
                with urllib.request.urlopen(req, timeout=15.0) as resp:
                    return json.loads(resp.read().decode("utf-8"))

            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{lab_port}/", timeout=5.0) as html_resp:
                    html = html_resp.read().decode("utf-8")
                    self.assertEqual(html_resp.status, 200)
                    self.assertIn("Neev Trade Lab", html)
                    self.assertIn("roiScoreboardGrid", html)

                st = _req("GET", "/api/status")
                self.assertTrue(st["neev_kernel"]["reachable"])
                self.assertEqual(st["neev_kernel"]["mode"], "http_live")

                gate = _req(
                    "POST",
                    "/api/gate/evaluate",
                    {
                        "symbol": "SPY",
                        "strategy": "vertical_credit_spread",
                        "account_equity": 50000,
                        "max_risk_pct": 0.02,
                        "contracts": 2,
                        "width": 5,
                        "premium": 1.5,
                        "dte": 35,
                        "thesis": "Live HTTP integration SPY credit spread",
                    },
                )
                self.assertEqual(gate["verdict"]["neev_mode"], "http_live")
                self.assertEqual(gate["verdict"]["gate_status"], "ALIGNED")
                self.assertAlmostEqual(gate["verdict"]["computed_metrics"]["max_loss_dollars"], 700.0, places=2)

                opened = _req("POST", "/api/trades/open", {"plan": gate["plan"], "overridden": False})
                trade_id = opened["trade"]["trade_id"]

                closed = _req("POST", "/api/trades/close", {"trade_id": trade_id, "exit_price": 0.45})
                self.assertEqual(closed["autopsy"]["process_quadrant"], "DISCIPLINED_WIN")
                self.assertEqual(closed["autopsy"]["neev_mode"], "http_live")

                # Verify CSV sample import endpoint + scoreboard over live HTTP
                csv_imp = _req("POST", "/api/import/csv", {"sample_name": "sample_thinkorswim.csv"})
                self.assertEqual(csv_imp["detected_broker"], "thinkorswim")
                self.assertGreaterEqual(csv_imp["imported_trades_count"], 2)

                sb = _req("GET", "/api/scoreboard")
                self.assertEqual(sb["aligned_bucket"]["count"], 1)
                self.assertGreaterEqual(sb["overridden_bucket"]["count"], 2)

                debrief = _req("POST", "/api/autopsy/debrief", {"trade_id": trade_id})
                self.assertEqual(debrief["_neev_mode"], "http_live")
            finally:
                lab_srv.shutdown()
                lab_srv.server_close()
                neev_srv.shutdown()
                neev_srv.server_close()


if __name__ == "__main__":
    unittest.main()
