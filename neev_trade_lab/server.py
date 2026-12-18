"""Neev Trade Lab HTTP Server — serves the Trading Cockpit UI and Paper-Trading REST API."""

from __future__ import annotations

import argparse
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from neev_trade_lab.alpaca_connector import AlpacaPaperConnector
from neev_trade_lab.autopsy_engine import compute_scoreboard, run_post_trade_autopsy
from neev_trade_lab.csv_importer import import_csv_into_ledger
from neev_trade_lab.models import TradePlan
from neev_trade_lab.neev_client import NeevKernelClient
from neev_trade_lab.paper_ledger import PaperLedgerStore
from neev_trade_lab.pre_trade_gate import evaluate_pre_trade_plan


REPO_ROOT = Path(__file__).resolve().parents[1]
UI_PATH = REPO_ROOT / "ui" / "index.html"
SAMPLE_DIR = REPO_ROOT / "sample_data"
DEFAULT_DB_PATH = REPO_ROOT / "data" / "paper_ledger.db"


class TradeLabApp:
    """Dependency-injected application container for easy testing and live HTTP serving."""

    def __init__(
        self,
        *,
        db_path: str | Path = DEFAULT_DB_PATH,
        neev_client: NeevKernelClient | None = None,
        alpaca: AlpacaPaperConnector | None = None,
    ) -> None:
        self.ledger = PaperLedgerStore(db_path)
        self.neev = neev_client or NeevKernelClient()
        self.alpaca = alpaca or AlpacaPaperConnector()

    def handle_get_status(self) -> dict[str, Any]:
        return {
            "app": "neev-trade-lab",
            "version": "0.1.0",
            "neev_kernel": self.neev.status(),
            "alpaca_paper": self.alpaca.status(),
            "scoreboard_summary": compute_scoreboard(self.ledger, self.neev),
        }

    def handle_gate_evaluate(self, payload: dict[str, Any]) -> dict[str, Any]:
        plan = TradePlan.from_dict(payload)
        verdict = evaluate_pre_trade_plan(plan, self.neev)
        self.ledger.save_plan(plan, verdict)
        return {"plan": plan.to_dict(), "verdict": verdict.to_dict()}

    def handle_open_trade(self, payload: dict[str, Any]) -> dict[str, Any]:
        plan = TradePlan.from_dict(payload.get("plan") if isinstance(payload.get("plan"), dict) else payload)
        verdict = evaluate_pre_trade_plan(plan, self.neev)
        overridden = bool(payload.get("overridden", False))
        override_reason = str(payload.get("override_reason", "")).strip()
        fill_source = str(payload.get("fill_source", "ledger")).strip().lower()

        if verdict.gate_status in ("BLOCKED", "CAUTION") and not overridden:
            return {
                "error": (
                    f"Pre-Trade Gate returned {verdict.gate_status}. "
                    "Fix missing fields/defeaters OR explicitly pass overridden=true with override_reason to log an override."
                ),
                "gate_status": verdict.gate_status,
                "verdict": verdict.to_dict(),
            }
        if overridden and verdict.gate_status != "ALIGNED" and not override_reason:
            return {
                "error": "An explicit override_reason is required whenever overriding a Kleene/Prakken gate warning.",
                "gate_status": verdict.gate_status,
            }

        if fill_source == "alpaca_paper":
            return self.alpaca.submit_paper_order(
                plan=plan,
                verdict=verdict,
                ledger=self.ledger,
                overridden=overridden,
                override_reason=override_reason,
            )

        trade = self.ledger.open_paper_trade(
            plan=plan,
            verdict=verdict,
            fill_source="ledger",
            overridden=overridden,
            override_reason=override_reason,
        )
        return {"trade": trade.to_dict(), "verdict": verdict.to_dict()}

    def handle_close_trade(self, payload: dict[str, Any]) -> dict[str, Any]:
        trade_id = str(payload.get("trade_id", "")).strip()
        if not trade_id:
            raise ValueError("trade_id is required")
        if payload.get("exit_price") in (None, ""):
            raise ValueError("exit_price is required")
        exit_price = float(payload["exit_price"])
        trade = self.ledger.close_paper_trade(trade_id, exit_price=exit_price)
        autopsy_res = run_post_trade_autopsy(
            trade.trade_id,
            self.ledger,
            self.neev,
            post_factors=payload.get("post_factors") if isinstance(payload.get("post_factors"), dict) else None,
            notes=str(payload.get("notes", "")),
        )
        return autopsy_res

    def handle_import_csv(self, payload: dict[str, Any]) -> dict[str, Any]:
        csv_text = str(payload.get("csv_text", ""))
        sample_name = str(payload.get("sample_name", "")).strip()
        if not csv_text and sample_name:
            sample_file = SAMPLE_DIR / Path(sample_name).name
            if not sample_file.is_file():
                raise ValueError(f"Sample CSV not found: {sample_name}")
            csv_text = sample_file.read_text(encoding="utf-8")
        if not csv_text.strip():
            raise ValueError("csv_text is empty")
        broker_hint = str(payload.get("broker", "auto"))
        res = import_csv_into_ledger(csv_text, self.ledger, broker_hint=broker_hint)
        # Auto-run post-trade autopsy on any closed round-trip trades imported via CSV
        for trd in res["trades"]:
            if trd.get("status") == "CLOSED":
                run_post_trade_autopsy(trd["trade_id"], self.ledger, self.neev)
        return res

    def handle_autopsy_run(self, payload: dict[str, Any]) -> dict[str, Any]:
        trade_id = str(payload.get("trade_id", "")).strip()
        if not trade_id:
            raise ValueError("trade_id is required")
        return run_post_trade_autopsy(
            trade_id,
            self.ledger,
            self.neev,
            post_factors=payload.get("post_factors") if isinstance(payload.get("post_factors"), dict) else None,
            notes=str(payload.get("notes", "")),
        )

    def handle_autopsy_debrief(self, payload: dict[str, Any]) -> dict[str, Any]:
        trade_id = str(payload.get("trade_id", "")).strip()
        query = str(payload.get("query", "")).strip()
        if trade_id and not query:
            trade = self.ledger.get_trade(trade_id)
            if trade is not None:
                query = str((trade.autopsy_json or {}).get("recommended_neev_debrief_query") or "")
                if not query:
                    query = f"Explain risk discipline and expectancy for {trade.strategy.replace('_', ' ')}"
        if not query:
            query = "Explain post-trade process vs outcome discipline and trade expectancy"
        return self.neev.ask_socratic_debrief(query, domain_id="online_trading")


def make_handler(app: TradeLabApp) -> type[BaseHTTPRequestHandler]:
    class TradeLabHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            if os.environ.get("TRADE_LAB_QUIET") == "1":
                return
            super().log_message(format, *args)

        def _send_json(self, code: int, obj: Any) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(raw)

        def _send_html(self, code: int, html: str) -> None:
            raw = html.encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            if path in ("/", "/index.html"):
                if UI_PATH.is_file():
                    self._send_html(200, UI_PATH.read_text(encoding="utf-8"))
                else:
                    self._send_html(404, "<h1>UI not found</h1>")
                return
            if path == "/health":
                self._send_json(200, {"status": "ok", "app": "neev-trade-lab"})
                return
            if path == "/api/status":
                self._send_json(200, app.handle_get_status())
                return
            if path == "/api/trades":
                status_filter = (qs.get("status") or [None])[0]
                trades = [t.to_dict() for t in app.ledger.list_trades(status=status_filter)]
                self._send_json(200, {"trades": trades})
                return
            if path == "/api/scoreboard":
                self._send_json(200, compute_scoreboard(app.ledger, app.neev))
                return
            if path == "/api/samples/csv":
                files = sorted(p.name for p in SAMPLE_DIR.glob("*.csv")) if SAMPLE_DIR.is_dir() else []
                self._send_json(200, {"samples": files})
                return
            self._send_json(404, {"error": f"Not found: {path}"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            try:
                data = json.loads(raw_body) if raw_body.strip() else {}
            except json.JSONDecodeError as exc:
                self._send_json(400, {"error": f"Invalid JSON: {exc}"})
                return

            try:
                if path == "/api/gate/evaluate":
                    self._send_json(200, app.handle_gate_evaluate(data))
                    return
                if path == "/api/trades/open":
                    res = app.handle_open_trade(data)
                    self._send_json(400 if "error" in res else 200, res)
                    return
                if path == "/api/trades/close":
                    self._send_json(200, app.handle_close_trade(data))
                    return
                if path == "/api/import/csv":
                    self._send_json(200, app.handle_import_csv(data))
                    return
                if path == "/api/alpaca/sync":
                    self._send_json(200, app.alpaca.sync_fills_into_ledger(app.ledger))
                    return
                if path == "/api/autopsy/run":
                    self._send_json(200, app.handle_autopsy_run(data))
                    return
                if path == "/api/autopsy/debrief":
                    self._send_json(200, app.handle_autopsy_debrief(data))
                    return
                self._send_json(404, {"error": f"Not found: {path}"})
            except (ValueError, KeyError, RuntimeError) as exc:
                self._send_json(400, {"error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})

    return TradeLabHandler


def create_server(
    host: str = "127.0.0.1",
    port: int = 8890,
    app: TradeLabApp | None = None,
) -> ThreadingHTTPServer:
    instance = app or TradeLabApp()
    return ThreadingHTTPServer((host, port), make_handler(instance))


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Neev Trade Lab Paper-Trading Cockpit Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8890)
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH))
    parser.add_argument("--neev-url", default=os.environ.get("NEEV_API_BASE_URL", "http://127.0.0.1:8787"))
    args = parser.parse_args()

    app = TradeLabApp(db_path=args.db, neev_client=NeevKernelClient(base_url=args.neev_url))
    srv = create_server(host=args.host, port=args.port, app=app)
    print(f"[neev-trade-lab] Listening on http://{args.host}:{args.port} (Neev Kernel: {args.neev_url})")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
