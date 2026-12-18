# Neev Trade Lab (`OPTIONS-REPOSITORY`)

**Paper-Trading Application ("For Trading")** built strictly above the domain-agnostic [neev-director](../neev-director) Understanding Kernel (`100% ZERO_LEAKAGE_OK`).

Tests the core hypothesis empirically on paper before risking real capital: **do trades aligned with Neev's Kleene $K_3$, AST math, and Prakken/Sartor defeasible factor gates outperform overridden/unplanned trades?**

## Capabilities
- **Both Equities & Options:** Long/Short Stock + Long Call, Long Put, Vertical Debit Spread, Vertical Credit Spread, Covered Call, and Iron Condor.
- **Pre-Trade Logic Gate (`< 15 sec`):**
  - **Kleene $K_3$ Completeness Guard:** Blocks vague plans (missing stop/invalidation or inverted risk geometry).
  - **Exact Neev AST Math (`/api/formula/evaluate`):** Zero-hallucination position sizing, breakevens, max risk/reward, and static yield with cryptographic `proof_hash`.
  - **Prakken/Sartor Factor Gate (`/api/factors/evaluate`):** Qualitative execution, PDT, liquidity, pre-event IV crush, and short-DTE pin-risk defeaters.
  - **Anti-Sycophantic Steel-Man Counter-Thesis:** Surfaces the sharpest case against the trade before entry.
- **All 3 Paper Fill Engines:**
  1. **Built-in SQLite Paper Ledger** (`data/paper_ledger.db`)
  2. **Multi-Broker Paper CSV Importer** (ThinkOrSwim/Schwab, IBKR, Tastytrade, Robinhood, Generic — bundled fixtures in `sample_data/`)
  3. **Alpaca Paper Trading API Connector** (hard-locked to `https://paper-api.alpaca.markets`, explicitly blocking live brokerage URLs)
- **Post-Trade Socratic Autopsy & ROI Scoreboard:**
  - **2×2 Process vs. Outcome Matrix** (`DISCIPLINED_WIN`, `GOOD_PROCESS_LOSS`, `LUCKY_BAD_HABIT`, `PREVENTABLE_LOSS`)
  - **Aligned vs. Overridden ROI Scoreboard** + **Repeat Mistake Radar**
  - **1-Click Neev Socratic Debrief** (`/api/ask`)

## Quick Start

```bash
# 1. Start Neev-Director Understanding Kernel (terminal 1)
cd ../neev-director
.venv/bin/python scripts/serve_testbed.py --port 8787

# 2. Start Neev Trade Lab Cockpit (terminal 2)
cd ../OPTIONS-REPOSITORY
python3 -m neev_trade_lab.server --port 8890 --neev-url http://127.0.0.1:8787

# Optional: enable Alpaca Paper API submission & fill sync
export APCA_API_KEY_ID="your-paper-key-id"
export APCA_API_SECRET_KEY="your-paper-secret-key"
export APCA_API_BASE_URL="https://paper-api.alpaca.markets"
```

## Run Tests (Unit + Live HTTP-to-HTTP Integration)

```bash
# Run with neev-director's .venv to exercise live HTTP integration against Neev-Director too
../neev-director/.venv/bin/python -m unittest discover -s tests -v
```
