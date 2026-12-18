"""Engine 2: Multi-Broker Paper CSV Importer (ThinkOrSwim/Schwab, IBKR, Tastytrade, Robinhood, Generic)."""

from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass
from typing import Any

from neev_trade_lab.models import format_occ_symbol
from neev_trade_lab.paper_ledger import PaperLedgerStore


@dataclass
class NormalizedFill:
    broker: str
    symbol: str
    occ_symbol: str
    asset_type: str  # equity | option
    strategy: str
    side: str  # buy | sell
    pos_effect: str  # OPEN | CLOSE | AUTO
    quantity: float
    price: float
    timestamp: str
    exit_price: float | None = None
    planned_risk_dollars: float | None = None
    notes: str = ""


def _parse_float(raw: Any) -> float:
    cleaned = str(raw or "").strip().replace("$", "").replace(",", "").replace("+", "")
    if not cleaned:
        return 0.0
    return float(cleaned)


def detect_broker_format(headers: list[str]) -> str:
    low = {h.strip().lower() for h in headers if h}
    if {"exec time", "pos effect", "side", "symbol"}.issubset(low):
        return "thinkorswim"
    if {"t. price", "quantity", "symbol"}.issubset(low) or {"tradeprice", "symbol"}.issubset(low):
        return "ibkr"
    if {"instrument type", "action", "average price"}.issubset(low) or {"instrument type", "action", "value"}.issubset(low):
        return "tastytrade"
    if {"activity date", "instrument", "trans code"}.issubset(low):
        return "robinhood"
    return "generic"


def _infer_option_from_symbol(sym: str) -> tuple[str, str, str]:
    """Detect OCC-like option string, returning (underlying, occ_symbol, strategy_hint)."""
    s = sym.strip().upper().replace(" ", "")
    m = re.match(r"^([A-Z]{1,6})(\d{6})([CP])(\d{8})$", s)
    if m:
        und, _yymmdd, cp, _k = m.groups()
        return und, s, ("long_call" if cp == "C" else "long_put")
    return sym.strip().upper(), "", "long_stock"


def parse_broker_csv(csv_text: str, broker_hint: str = "auto") -> tuple[str, list[NormalizedFill]]:
    """Parse raw CSV text from ThinkOrSwim, IBKR, Tastytrade, Robinhood, or Generic exports."""
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    headers = reader.fieldnames or []
    broker = detect_broker_format(headers) if broker_hint == "auto" else broker_hint.lower()
    fills: list[NormalizedFill] = []

    for row in reader:
        norm_row = {str(k or "").strip().lower(): str(v or "").strip() for k, v in row.items()}
        if not any(norm_row.values()):
            continue

        if broker == "thinkorswim":
            sym = norm_row.get("symbol", "").upper()
            side = "buy" if norm_row.get("side", "").upper().startswith("B") else "sell"
            pos = "OPEN" if "OPEN" in norm_row.get("pos effect", "").upper() else "CLOSE"
            qty = abs(_parse_float(norm_row.get("qty", "0")))
            px = _parse_float(norm_row.get("net price") or norm_row.get("price") or "0")
            otype = norm_row.get("type", "").upper()
            is_opt = otype in ("CALL", "PUT") or bool(norm_row.get("strike"))
            strike = _parse_float(norm_row.get("strike", "0"))
            exp = norm_row.get("exp", "")
            occ = format_occ_symbol(sym, exp, otype or "C", strike) if is_opt and strike > 0 else ""
            strat = (
                ("long_call" if otype == "CALL" else "long_put")
                if is_opt
                else ("long_stock" if side == "buy" else "short_stock")
            )
            fills.append(
                NormalizedFill(
                    broker="thinkorswim",
                    symbol=sym,
                    occ_symbol=occ,
                    asset_type="option" if is_opt else "equity",
                    strategy=strat,
                    side=side,
                    pos_effect=pos,
                    quantity=qty,
                    price=px,
                    timestamp=norm_row.get("exec time", ""),
                )
            )

        elif broker == "ibkr":
            raw_sym = norm_row.get("symbol", "")
            und, occ, strat_hint = _infer_option_from_symbol(raw_sym)
            cat = norm_row.get("asset category", "").lower()
            is_opt = "opt" in cat or bool(occ)
            qty_raw = _parse_float(norm_row.get("quantity", "0"))
            side = "buy" if qty_raw >= 0 else "sell"
            if norm_row.get("buy/sell", "").upper().startswith("S"):
                side = "sell"
            code = norm_row.get("code", "").upper()
            pos = "OPEN" if "O" in code else ("CLOSE" if "C" in code else "AUTO")
            px = _parse_float(norm_row.get("t. price") or norm_row.get("tradeprice") or "0")
            fills.append(
                NormalizedFill(
                    broker="ibkr",
                    symbol=und,
                    occ_symbol=occ,
                    asset_type="option" if is_opt else "equity",
                    strategy=strat_hint if is_opt else ("long_stock" if side == "buy" else "short_stock"),
                    side=side,
                    pos_effect=pos,
                    quantity=abs(qty_raw),
                    price=px,
                    timestamp=norm_row.get("date/time", ""),
                )
            )

        elif broker == "tastytrade":
            raw_sym = norm_row.get("symbol", "")
            und, occ, strat_hint = _infer_option_from_symbol(raw_sym)
            itype = norm_row.get("instrument type", "").lower()
            is_opt = "option" in itype or bool(occ)
            action = norm_row.get("action", "").upper()
            side = "buy" if "BUY" in action else "sell"
            pos = "OPEN" if "OPEN" in action else ("CLOSE" if "CLOSE" in action else "AUTO")
            qty = abs(_parse_float(norm_row.get("quantity", "0")))
            px = abs(_parse_float(norm_row.get("average price") or norm_row.get("price") or "0"))
            fills.append(
                NormalizedFill(
                    broker="tastytrade",
                    symbol=und,
                    occ_symbol=occ,
                    asset_type="option" if is_opt else "equity",
                    strategy=strat_hint if is_opt else ("long_stock" if side == "buy" else "short_stock"),
                    side=side,
                    pos_effect=pos,
                    quantity=qty,
                    price=px,
                    timestamp=norm_row.get("date", ""),
                )
            )

        elif broker == "robinhood":
            raw_sym = norm_row.get("instrument", "")
            und, occ, strat_hint = _infer_option_from_symbol(raw_sym)
            code = norm_row.get("trans code", "").upper()
            is_opt = code in ("BTO", "STC", "STO", "BTC") or bool(occ)
            side = "buy" if code in ("BUY", "BTO", "BTC") else "sell"
            pos = "OPEN" if code in ("BTO", "STO", "BUY") else ("CLOSE" if code in ("STC", "BTC", "SELL") else "AUTO")
            qty = abs(_parse_float(norm_row.get("quantity", "0")))
            px = abs(_parse_float(norm_row.get("price", "0")))
            fills.append(
                NormalizedFill(
                    broker="robinhood",
                    symbol=und,
                    occ_symbol=occ,
                    asset_type="option" if is_opt else "equity",
                    strategy=strat_hint if is_opt else ("long_stock" if side == "buy" else "short_stock"),
                    side=side,
                    pos_effect=pos,
                    quantity=qty,
                    price=px,
                    timestamp=norm_row.get("activity date", ""),
                )
            )

        else:
            # Generic CSV supporting either paired open/close rows or single round-trip rows
            sym = norm_row.get("symbol", "").upper()
            strat = norm_row.get("strategy", "long_stock").lower()
            is_opt = strat not in ("long_stock", "short_stock")
            side = norm_row.get("side", "buy").lower()
            qty = abs(_parse_float(norm_row.get("quantity") or norm_row.get("qty") or "0"))
            entry_px = _parse_float(norm_row.get("entry_price") or norm_row.get("price") or "0")
            exit_raw = norm_row.get("exit_price", "")
            exit_px = _parse_float(exit_raw) if exit_raw != "" else None
            risk_raw = norm_row.get("planned_risk_dollars", "")
            risk_val = _parse_float(risk_raw) if risk_raw != "" else None
            fills.append(
                NormalizedFill(
                    broker="generic",
                    symbol=sym,
                    occ_symbol=norm_row.get("occ_symbol", ""),
                    asset_type="option" if is_opt else "equity",
                    strategy=strat,
                    side=side,
                    pos_effect="ROUNDTRIP" if exit_px is not None else norm_row.get("pos_effect", "AUTO").upper(),
                    quantity=qty,
                    price=entry_px,
                    exit_price=exit_px,
                    planned_risk_dollars=risk_val,
                    timestamp=norm_row.get("opened_at") or norm_row.get("timestamp") or "",
                    notes=norm_row.get("notes", ""),
                )
            )

    return broker, fills


def import_csv_into_ledger(
    csv_text: str,
    ledger: PaperLedgerStore,
    *,
    broker_hint: str = "auto",
) -> dict[str, Any]:
    """Import normalized broker CSV fills into SQLite ledger, pairing opens/closes & flagging unplanned entries."""
    broker, fills = parse_broker_csv(csv_text, broker_hint=broker_hint)
    open_lots: dict[str, list[NormalizedFill]] = {}
    imported_trades: list[dict[str, Any]] = []
    unplanned_count = 0

    for f in fills:
        if f.quantity <= 0 or not f.symbol:
            continue
        if f.pos_effect == "ROUNDTRIP" and f.exit_price is not None:
            trd = ledger.record_unplanned_trade(
                symbol=f.symbol,
                asset_type=f.asset_type,
                strategy=f.strategy,
                side=f.side,
                quantity=f.quantity,
                entry_price=f.price,
                exit_price=f.exit_price,
                fill_source="csv",
                occ_symbol=f.occ_symbol,
                planned_risk_dollars=f.planned_risk_dollars,
                opened_at=f.timestamp or None,
                notes=f.notes or f"Imported from {broker} CSV.",
            )
            imported_trades.append(trd.to_dict())
            unplanned_count += 1
            continue

        key = f.occ_symbol or f.symbol
        is_close = f.pos_effect == "CLOSE" or (
            f.pos_effect == "AUTO" and key in open_lots and open_lots[key] and open_lots[key][0].side != f.side
        )
        if is_close and key in open_lots and open_lots[key]:
            opener = open_lots[key].pop(0)
            trd = ledger.record_unplanned_trade(
                symbol=opener.symbol,
                asset_type=opener.asset_type,
                strategy=opener.strategy,
                side=opener.side,
                quantity=min(opener.quantity, f.quantity),
                entry_price=opener.price,
                exit_price=f.price,
                fill_source="csv",
                occ_symbol=opener.occ_symbol,
                opened_at=opener.timestamp or None,
                closed_at=f.timestamp or None,
                notes=f"Paired round-trip from {broker} CSV without logged Pre-Trade Plan.",
            )
            imported_trades.append(trd.to_dict())
            unplanned_count += 1
        else:
            open_lots.setdefault(key, []).append(f)

    # Any remaining unpaired fills become OPEN paper trades
    for lots in open_lots.values():
        for opener in lots:
            trd = ledger.record_unplanned_trade(
                symbol=opener.symbol,
                asset_type=opener.asset_type,
                strategy=opener.strategy,
                side=opener.side,
                quantity=opener.quantity,
                entry_price=opener.price,
                exit_price=None,
                fill_source="csv",
                occ_symbol=opener.occ_symbol,
                opened_at=opener.timestamp or None,
                notes=f"Open position imported from {broker} CSV.",
            )
            imported_trades.append(trd.to_dict())
            unplanned_count += 1

    return {
        "detected_broker": broker,
        "parsed_fills": len(fills),
        "imported_trades_count": len(imported_trades),
        "unplanned_flagged_count": unplanned_count,
        "trades": imported_trades,
    }
