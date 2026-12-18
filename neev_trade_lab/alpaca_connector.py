"""Engine 3: Alpaca Paper Trading API Connector (hard-locked to paper-api.alpaca.markets)."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from neev_trade_lab.models import GateVerdict, TradePlan, format_occ_symbol
from neev_trade_lab.paper_ledger import CREDIT_OPTION_STRATEGIES, PaperLedgerStore


DEFAULT_ALPACA_PAPER_URL = "https://paper-api.alpaca.markets"
ALLOWED_PAPER_HOSTS = frozenset({"paper-api.alpaca.markets", "127.0.0.1", "localhost"})


def validate_paper_only_url(url: str) -> str:
    """Hard safety invariant: refuse live brokerage hosts so paper tests can never risk real money."""
    clean = str(url or DEFAULT_ALPACA_PAPER_URL).strip().rstrip("/")
    parsed = urllib.parse.urlparse(clean)
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_PAPER_HOSTS:
        raise ValueError(
            f"Safety block: '{host}' is not an allowed Alpaca Paper host. "
            f"Only paper-api.alpaca.markets (or localhost mocks) are permitted."
        )
    return clean


class AlpacaPaperConnector:
    """Minimal, zero-dependency Alpaca Paper Trading v2 client with injectable mock transport."""

    def __init__(
        self,
        api_key: str | None = None,
        api_secret: str | None = None,
        base_url: str | None = None,
        timeout_sec: float = 8.0,
        transport: Callable[[str, str, dict[str, Any] | None], dict[str, Any] | list[Any]] | None = None,
    ) -> None:
        self.api_key = api_key if api_key is not None else os.environ.get("APCA_API_KEY_ID", "")
        self.api_secret = api_secret if api_secret is not None else os.environ.get("APCA_API_SECRET_KEY", "")
        raw_url = base_url if base_url is not None else (os.environ.get("APCA_API_BASE_URL") or DEFAULT_ALPACA_PAPER_URL)
        self.base_url = validate_paper_only_url(raw_url)
        self.timeout_sec = timeout_sec
        self._transport = transport

    def is_configured(self) -> bool:
        return bool(self._transport is not None or (self.api_key and self.api_secret))

    def status(self) -> dict[str, Any]:
        return {
            "configured": self.is_configured(),
            "paper_only_enforced": True,
            "base_url": self.base_url,
            "mode": "mock_transport" if self._transport is not None else ("env_keys_ready" if self.is_configured() else "keys_not_set"),
            "required_env_vars": ["APCA_API_KEY_ID", "APCA_API_SECRET_KEY"],
        }

    def _request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if self._transport is not None:
            return self._transport(method, path, body)
        if not self.api_key or not self.api_secret:
            raise RuntimeError(
                "Alpaca Paper API keys not configured. Set APCA_API_KEY_ID and APCA_API_SECRET_KEY "
                "(paper-api.alpaca.markets) to submit or sync live paper orders."
            )
        headers = {
            "APCA-API-KEY-ID": self.api_key,
            "APCA-API-SECRET-KEY": self.api_secret,
            "Accept": "application/json",
            "Content-Type": "application/json",
        }
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def get_account(self) -> dict[str, Any]:
        return dict(self._request("GET", "/v2/account"))

    def build_order_payload(self, plan: TradePlan, verdict: GateVerdict) -> dict[str, Any]:
        """Build an Alpaca Paper v2 order payload for Equities or Single/Multi-Leg Options."""
        if plan.asset_type == "equity":
            qty = int(
                plan.shares
                or verdict.computed_metrics.get("planned_shares")
                or verdict.computed_metrics.get("recommended_max_shares")
                or 1
            )
            side = "sell" if plan.strategy == "short_stock" else "buy"
            payload: dict[str, Any] = {
                "symbol": plan.symbol,
                "qty": str(qty),
                "side": side,
                "type": "limit" if plan.entry_price else "market",
                "time_in_force": "day",
            }
            if plan.entry_price:
                payload["limit_price"] = str(round(plan.entry_price, 2))
            if plan.stop_price and plan.target_price:
                payload["order_class"] = "bracket"
                payload["stop_loss"] = {"stop_price": str(round(plan.stop_price, 2))}
                payload["take_profit"] = {"limit_price": str(round(plan.target_price, 2))}
            return payload

        contracts = int(plan.contracts or verdict.computed_metrics.get("contracts") or 1)
        exp = plan.expiration or "2027-01-15"
        right = "P" if ("put" in plan.strategy or plan.option_type == "put") else "C"

        if plan.strategy in ("long_call", "long_put"):
            occ = format_occ_symbol(plan.symbol, exp, right, float(plan.strike or 0.0))
            payload = {
                "symbol": occ,
                "qty": str(contracts),
                "side": "buy",
                "type": "limit" if plan.premium else "market",
                "time_in_force": "day",
            }
            if plan.premium:
                payload["limit_price"] = str(round(plan.premium, 2))
            return payload

        if plan.strategy in ("vertical_debit_spread", "vertical_credit_spread"):
            long_k = float(plan.long_strike or plan.strike or 100.0)
            short_k = float(plan.short_strike or (long_k + float(plan.width or 5.0)))
            legs = [
                {
                    "symbol": format_occ_symbol(plan.symbol, exp, right, long_k),
                    "ratio_qty": "1",
                    "side": "buy",
                    "position_intent": "buy_to_open",
                },
                {
                    "symbol": format_occ_symbol(plan.symbol, exp, right, short_k),
                    "ratio_qty": "1",
                    "side": "sell",
                    "position_intent": "sell_to_open",
                },
            ]
            payload = {
                "order_class": "mleg",
                "qty": str(contracts),
                "type": "limit" if plan.premium else "market",
                "time_in_force": "day",
                "legs": legs,
            }
            if plan.premium:
                signed_limit = -abs(plan.premium) if plan.strategy == "vertical_credit_spread" else abs(plan.premium)
                payload["limit_price"] = str(round(signed_limit, 2))
            return payload

        if plan.strategy == "iron_condor":
            p_short = float(plan.put_short_strike or 95.0)
            p_long = float(plan.put_long_strike or (p_short - float(plan.width or 5.0)))
            c_short = float(plan.call_short_strike or 105.0)
            c_long = float(plan.call_long_strike or (c_short + float(plan.width or 5.0)))
            payload = {
                "order_class": "mleg",
                "qty": str(contracts),
                "type": "limit" if plan.premium else "market",
                "time_in_force": "day",
                "legs": [
                    {"symbol": format_occ_symbol(plan.symbol, exp, "P", p_long), "ratio_qty": "1", "side": "buy", "position_intent": "buy_to_open"},
                    {"symbol": format_occ_symbol(plan.symbol, exp, "P", p_short), "ratio_qty": "1", "side": "sell", "position_intent": "sell_to_open"},
                    {"symbol": format_occ_symbol(plan.symbol, exp, "C", c_short), "ratio_qty": "1", "side": "sell", "position_intent": "sell_to_open"},
                    {"symbol": format_occ_symbol(plan.symbol, exp, "C", c_long), "ratio_qty": "1", "side": "buy", "position_intent": "buy_to_open"},
                ],
            }
            if plan.premium:
                payload["limit_price"] = str(round(-abs(plan.premium), 2))
            return payload

        # Covered call: short call overlay leg
        occ = format_occ_symbol(plan.symbol, exp, "C", float(plan.strike or 0.0))
        payload = {
            "symbol": occ,
            "qty": str(contracts),
            "side": "sell",
            "type": "limit" if plan.premium else "market",
            "time_in_force": "day",
        }
        if plan.premium:
            payload["limit_price"] = str(round(plan.premium, 2))
        return payload

    def submit_paper_order(
        self,
        *,
        plan: TradePlan,
        verdict: GateVerdict,
        ledger: PaperLedgerStore,
        overridden: bool = False,
        override_reason: str = "",
    ) -> dict[str, Any]:
        payload = self.build_order_payload(plan, verdict)
        order_resp = self._request("POST", "/v2/orders", payload)
        ext_id = str(order_resp.get("id") or "")
        fill_px_raw = order_resp.get("filled_avg_price") or order_resp.get("limit_price")
        entry_px = abs(float(fill_px_raw)) if fill_px_raw not in (None, "") else None
        trade = ledger.open_paper_trade(
            plan=plan,
            verdict=verdict,
            fill_source="alpaca_paper",
            overridden=overridden,
            override_reason=override_reason,
            entry_price_override=entry_px,
            external_order_id=ext_id,
        )
        return {"alpaca_order": order_resp, "order_payload": payload, "trade": trade.to_dict()}

    def list_orders(self, status: str = "all", limit: int = 50) -> list[dict[str, Any]]:
        res = self._request("GET", f"/v2/orders?status={urllib.parse.quote(status)}&limit={int(limit)}")
        return list(res) if isinstance(res, list) else []

    def sync_fills_into_ledger(self, ledger: PaperLedgerStore, limit: int = 50) -> dict[str, Any]:
        """Pull filled Alpaca Paper orders, close matching open trades, or log unplanned entries."""
        orders = self.list_orders(status="closed", limit=limit)
        synced = 0
        closed_matches = 0
        unplanned_new = 0

        for o in orders:
            if str(o.get("status", "")).lower() != "filled":
                continue
            ext_id = str(o.get("id") or "")
            if ledger.find_by_external_id(ext_id) is not None:
                continue
            sym_raw = str(o.get("symbol") or "").upper()
            if not sym_raw:
                continue
            qty = abs(float(o.get("filled_qty") or o.get("qty") or 0.0))
            px = abs(float(o.get("filled_avg_price") or 0.0))
            side = str(o.get("side") or "buy").lower()
            asset_cls = str(o.get("asset_class") or "").lower()
            is_opt = "option" in asset_cls or len(sym_raw) >= 15
            und = sym_raw[:4] if is_opt and sym_raw[4:5].isdigit() else (sym_raw.split()[0] if not is_opt else "".join(ch for ch in sym_raw[:6] if ch.isalpha()))
            occ = sym_raw if is_opt else ""

            # Check if this closes an existing OPEN alpaca_paper trade for the same symbol/occ
            open_trades = ledger.list_trades(status="OPEN")
            matched_open = None
            for ot in open_trades:
                if ot.fill_source == "alpaca_paper" and (
                    (occ and ot.occ_symbol == occ) or (not occ and ot.symbol == und)
                ) and ot.side != side:
                    matched_open = ot
                    break

            if matched_open is not None:
                ledger.close_paper_trade(
                    matched_open.trade_id,
                    exit_price=px,
                    closed_at=str(o.get("filled_at") or "") or None,
                )
                closed_matches += 1
                synced += 1
            else:
                strat = (
                    ("long_call" if "C" in occ[len(und) + 6 : len(und) + 7] else "long_put")
                    if is_opt
                    else ("long_stock" if side == "buy" else "short_stock")
                )
                ledger.record_unplanned_trade(
                    symbol=und,
                    asset_type="option" if is_opt else "equity",
                    strategy=strat,
                    side=side,
                    quantity=qty,
                    entry_price=px,
                    exit_price=None,
                    fill_source="alpaca_paper",
                    external_order_id=ext_id,
                    occ_symbol=occ,
                    opened_at=str(o.get("filled_at") or "") or None,
                    notes="Synced from Alpaca Paper without matching Neev Pre-Trade Plan.",
                )
                unplanned_new += 1
                synced += 1

        return {
            "orders_inspected": len(orders),
            "synced_count": synced,
            "closed_matches": closed_matches,
            "unplanned_flagged": unplanned_new,
        }
