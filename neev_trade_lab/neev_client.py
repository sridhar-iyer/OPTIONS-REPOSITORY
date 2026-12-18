"""HTTP client for the domain-agnostic Neev-Director Understanding Kernel with transparent offline parity."""

from __future__ import annotations

import hashlib
import json
import math
import os
import urllib.error
import urllib.request
from typing import Any


DEFAULT_NEEV_URL = "http://127.0.0.1:8787"


def _local_proof_hash(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


class NeevKernelClient:
    """Calls Neev-Director over HTTP; falls back to deterministic local mirror only if server is unreachable."""

    def __init__(
        self,
        base_url: str | None = None,
        access_key: str | None = None,
        timeout_sec: float = 4.0,
        allow_offline_fallback: bool = True,
    ) -> None:
        self.base_url = (base_url or os.environ.get("NEEV_API_BASE_URL") or DEFAULT_NEEV_URL).rstrip("/")
        self.access_key = access_key if access_key is not None else os.environ.get("NEEV_ACCESS_KEY", "")
        self.timeout_sec = timeout_sec
        self.allow_offline_fallback = allow_offline_fallback

    def _headers(self) -> dict[str, str]:
        hdrs = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.access_key:
            hdrs["X-Neev-Access-Key"] = self.access_key
        return hdrs

    def _get(self, path: str) -> dict[str, Any]:
        req = urllib.request.Request(f"{self.base_url}{path}", headers=self._headers(), method="GET")
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=self._headers(), method="POST")
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def status(self) -> dict[str, Any]:
        try:
            res = self._get("/api/slm/status")
            return {"reachable": True, "mode": "http_live", "base_url": self.base_url, "slm_status": res}
        except Exception as exc:
            return {
                "reachable": False,
                "mode": "offline_deterministic" if self.allow_offline_fallback else "unreachable",
                "base_url": self.base_url,
                "error": str(exc),
            }

    def evaluate_formula(
        self,
        formula_key: str,
        variables: dict[str, float | None],
        *,
        domain_id: str = "online_trading",
        use_defaults: bool = False,
    ) -> dict[str, Any]:
        try:
            res = self._post(
                "/api/formula/evaluate",
                {
                    "domain_id": domain_id,
                    "formula_key": formula_key,
                    "variables": variables,
                    "use_defaults": use_defaults,
                },
            )
            res["_neev_mode"] = "http_live"
            return res
        except Exception:
            if not self.allow_offline_fallback:
                raise
            return self._offline_formula(formula_key, variables, domain_id=domain_id)

    def evaluate_factors(
        self,
        proof_id: str,
        factor_overrides: dict[str, bool],
        *,
        query: str = "",
        domain_id: str = "online_trading",
    ) -> dict[str, Any]:
        try:
            res = self._post(
                "/api/factors/evaluate",
                {
                    "domain_id": domain_id,
                    "proof_id": proof_id,
                    "query": query,
                    "factor_overrides": factor_overrides,
                },
            )
            res["_neev_mode"] = "http_live"
            return res
        except Exception:
            if not self.allow_offline_fallback:
                raise
            return self._offline_factors(proof_id, factor_overrides, domain_id=domain_id)

    def ask_socratic_debrief(
        self,
        query: str,
        *,
        domain_id: str = "online_trading",
        selected_proof_id: str | None = None,
    ) -> dict[str, Any]:
        try:
            payload: dict[str, Any] = {"domain_id": domain_id, "query": query}
            if selected_proof_id:
                payload["selected_proof_id"] = selected_proof_id
            res = self._post("/api/ask", payload)
            res["_neev_mode"] = "http_live"
            return res
        except Exception as exc:
            if not self.allow_offline_fallback:
                raise
            return {
                "_neev_mode": "offline_deterministic",
                "offline_note": f"Neev server unreachable ({exc}); start neev-director for full animated 3-SLM debrief.",
                "domain_id": domain_id,
                "query": query,
                "selected_proof_id": selected_proof_id,
                "turns": [
                    {
                        "role": "ACTOR_USER",
                        "text": query,
                    },
                    {
                        "role": "ACTOR_MENTOR",
                        "text": "Audit process separately from P&L: verify whether stop-loss, position size cap, and event-volatility defeaters were respected before entry.",
                    },
                ],
            }

    # ------------------------------------------------------------------
    # Deterministic Offline Parity (exact AST & Prakken/Sartor mirror)
    # ------------------------------------------------------------------

    def _offline_formula(
        self,
        formula_key: str,
        variables: dict[str, float | None],
        *,
        domain_id: str,
    ) -> dict[str, Any]:
        specs: dict[str, tuple[str, list[str], Any]] = {
            "position_size_shares_formula": (
                "(equity * risk_pct) / stop_distance",
                ["equity", "risk_pct", "stop_distance"],
                lambda v: (v["equity"] * v["risk_pct"]) / v["stop_distance"] if v["stop_distance"] > 0 else None,
            ),
            "bid_ask_spread_bps_formula": (
                "((ask - bid) / mid) * 10000",
                ["ask", "bid", "mid"],
                lambda v: ((v["ask"] - v["bid"]) / v["mid"]) * 10000.0 if v["mid"] > 0 else None,
            ),
            "reward_to_risk_formula": (
                "(target - entry) / (entry - stop)",
                ["target", "entry", "stop"],
                lambda v: (v["target"] - v["entry"]) / (v["entry"] - v["stop"]) if v["entry"] > v["stop"] else None,
            ),
            "account_leverage_formula": (
                "notional / equity",
                ["notional", "equity"],
                lambda v: v["notional"] / v["equity"] if v["equity"] > 0 else None,
            ),
            "long_call_breakeven_formula": (
                "strike + premium",
                ["strike", "premium"],
                lambda v: v["strike"] + v["premium"] if v["strike"] > 0 and v["premium"] >= 0 else None,
            ),
            "vertical_debit_spread_max_rr_formula": (
                "(width - debit) / debit",
                ["width", "debit"],
                lambda v: (v["width"] - v["debit"]) / v["debit"] if v["debit"] > 0 and v["width"] > v["debit"] else None,
            ),
            "vertical_credit_spread_max_loss_formula": (
                "(width - credit) * contracts * 100",
                ["width", "credit", "contracts"],
                lambda v: (v["width"] - v["credit"]) * v["contracts"] * 100.0
                if v["width"] > v["credit"] and v["contracts"] > 0
                else None,
            ),
            "covered_call_static_return_formula": (
                "(premium / stock_entry) * 100",
                ["premium", "stock_entry"],
                lambda v: (v["premium"] / v["stock_entry"]) * 100.0 if v["stock_entry"] > 0 and v["premium"] >= 0 else None,
            ),
            "trade_expectancy_r_formula": (
                "(win_rate * avg_win_r) - ((1 - win_rate) * avg_loss_r)",
                ["win_rate", "avg_win_r", "avg_loss_r"],
                lambda v: (v["win_rate"] * v["avg_win_r"]) - ((1.0 - v["win_rate"]) * v["avg_loss_r"])
                if v["win_rate"] >= 0 and v["avg_loss_r"] > 0
                else None,
            ),
            "kelly_half_fraction_formula": (
                "0.5 * (win_rate - ((1 - win_rate) / payoff_ratio))",
                ["win_rate", "payoff_ratio"],
                lambda v: 0.5 * (v["win_rate"] - ((1.0 - v["win_rate"]) / v["payoff_ratio"]))
                if v["payoff_ratio"] > 0 and v["win_rate"] >= 0
                else None,
            ),
        }
        key = formula_key.replace("formula:", "")
        if key not in specs:
            return {"error": f"formula not found: {formula_key}", "_neev_mode": "offline_deterministic"}
        expr, reqs, fn = specs[key]
        missing = [r for r in reqs if variables.get(r) is None]
        if missing:
            core = {"domain_id": domain_id, "formula_key": key, "kleene_status": "INSUFFICIENT_FACTS", "value": None}
            return {
                **core,
                "expression": expr,
                "missing_variables": missing,
                "error_reason": f"Missing required inputs: {', '.join(missing)}",
                "proof_hash": _local_proof_hash(core),
                "_neev_mode": "offline_deterministic",
            }
        clean = {r: float(variables[r]) for r in reqs}  # type: ignore[arg-type]
        val = fn(clean)
        if val is None or not math.isfinite(val):
            core = {"domain_id": domain_id, "formula_key": key, "kleene_status": "INSUFFICIENT_FACTS", "value": None}
            return {
                **core,
                "expression": expr,
                "missing_variables": [],
                "error_reason": "Boundary condition guard violated.",
                "proof_hash": _local_proof_hash(core),
                "_neev_mode": "offline_deterministic",
            }
        core = {"domain_id": domain_id, "formula_key": key, "kleene_status": "VERIFIED", "value": round(val, 8)}
        return {
            **core,
            "expression": expr,
            "missing_variables": [],
            "error_reason": "",
            "proof_hash": _local_proof_hash(core),
            "_neev_mode": "offline_deterministic",
        }

    def _offline_factors(
        self,
        proof_id: str,
        overrides: dict[str, bool],
        *,
        domain_id: str,
    ) -> dict[str, Any]:
        rule_key = proof_id.replace("factor_rule:", "")
        f = {k: bool(v) for k, v in overrides.items()}
        verdict = "PERMITTED"
        active_defeaters: list[str] = []
        warrant = ""
        rebuttal = ""
        if rule_key == "pre_trade_execution_risk_gate":
            warrant = "Submitting an active trade is disciplined only when position risk stays capped within 2% equity, execution price is protected in thin books, and margin rules are respected."
            rebuttal = "An uncollared market order into an illiquid book or a margin PDT breach under $25,000 defeats an otherwise valid setup."
            if f.get("margin_pdt_breach_under_25k") and not f.get("limit_collar_or_settled_cash"):
                verdict = "PROHIBITED"
                active_defeaters.append("margin_pdt_breach_under_25k")
            elif f.get("uncollared_illiquid_market_order") and not f.get("limit_collar_or_settled_cash"):
                verdict = "VIOLATION_LIKELY"
                active_defeaters.append("uncollared_illiquid_market_order")
        elif rule_key == "options_event_iv_liquidity_gate":
            warrant = "Entering an options position is structurally sound when maximum risk is explicitly capped, contract bid-ask spreads are tight, and remaining time matches the thesis."
            rebuttal = "Buying inflated short-dated premium into earnings/FOMC, crossing a wide illiquid spread, or holding short strikes into expiration pin risk defeats a directional view."
            if f.get("short_dte_pin_assignment_hazard") and not f.get("sufficient_dte_exit_buffer"):
                verdict = "PROHIBITED"
                active_defeaters.append("short_dte_pin_assignment_hazard")
            if f.get("pre_event_iv_crush_exposure") and not f.get("sufficient_dte_exit_buffer"):
                if verdict != "PROHIBITED":
                    verdict = "VIOLATION_LIKELY"
                active_defeaters.append("pre_event_iv_crush_exposure")
            if f.get("wide_illiquid_option_spread") and not f.get("tight_liquid_option_chain"):
                if verdict != "PROHIBITED":
                    verdict = "VIOLATION_LIKELY"
                active_defeaters.append("wide_illiquid_option_spread")
        elif rule_key == "post_trade_process_discipline_gate":
            warrant = "A completed trade reflects repeatable edge when pre-trade invalidation, position sizing, and written thesis rules were honored regardless of short-run P&L."
            rebuttal = "Widening a stop mid-trade, overriding a pre-trade defeater, or revenge-trading invalidates process discipline even on a green trade."
            if f.get("widened_stop_or_averaged_down"):
                verdict = "PROHIBITED"
                active_defeaters.append("widened_stop_or_averaged_down")
            if f.get("unplanned_revenge_reentry"):
                verdict = "PROHIBITED"
                active_defeaters.append("unplanned_revenge_reentry")
            if f.get("overrode_pre_trade_defeater"):
                if verdict != "PROHIBITED":
                    verdict = "VIOLATION_LIKELY"
                active_defeaters.append("overrode_pre_trade_defeater")
        return {
            "domain_id": domain_id,
            "proof_id": f"factor_rule:{rule_key}",
            "factor_overrides": f,
            "proof_tree": {
                "factor_verdict": verdict,
                "warrant": warrant,
                "rebuttal": rebuttal,
                "active_defeaters": active_defeaters,
                "epistemic_mode": "DEFEASIBLE_WEIGHED",
            },
            "_neev_mode": "offline_deterministic",
        }
