"""Neev Trade Lab — Paper-Trading Pre-Trade Gate, Fill Engines & Post-Trade Socratic Coach.

Built strictly above the domain-agnostic Neev-Director Understanding Kernel (ZERO_LEAKAGE_OK).
Supports both Equities/Swing and Single/Multi-Leg Options across 3 paper fill engines:
  1. Built-in SQLite Paper Ledger
  2. Broker Paper CSV Importer (ThinkOrSwim/Schwab, IBKR, Tastytrade, Robinhood, Generic)
  3. Alpaca Paper Trading API Connector (hard-locked to paper-api.alpaca.markets)
"""

__version__ = "0.1.0"
