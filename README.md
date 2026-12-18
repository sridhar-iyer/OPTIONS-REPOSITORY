# Neev Trade Lab v0.2 (`OPTIONS-REPOSITORY`)

**Proof-Carrying Trading Application (`PAPER ⇄ LIVE` Dual-Mode)** built strictly above the domain-agnostic [neev-director](../neev-director) Understanding Kernel (`100% ZERO_LEAKAGE_OK`).

Architecture specification: [docs/V02_PROOF_CARRYING_BROKER_ADAPTER_SPEC.md](docs/V02_PROOF_CARRYING_BROKER_ADAPTER_SPEC.md)

## v0.2 Capabilities
- **Proof-Carrying `BrokerAdapter` Gateway (`neev_trade_lab/broker_adapter.py` + `server.js`):**
  - Every order compiles a tamper-evident **`OrderProofEnvelope`** carrying `client_order_id` idempotency, Kleene $K_3$ completeness verification, Popperian falsification predicate, Lorenzen Commitment Store check, and Toulmin Warrant/Rebuttal.
  - Pluggable venues: `PaperLedgerBrokerAdapter`, `ThinkOrSwimBrokerAdapter` (with **Multi-Leg Vertical Spread & 4-Leg Iron Condor CSV grouping**), and `AlpacaPaperBrokerAdapter` (hard-locked to `paper-api.alpaca.markets`).
- **`PAPER ⇄ LIVE` Dual-Mode + Paper-to-Live Graduation Gate:**
  - 2-step arming confirmation (type `LIVE`) with high-contrast mode isolation (`PAPER` sandbox vs. `LIVE` pre-trade gate + read-only fill sync).
  - Separate `PAPER` vs. `LIVE` ROI Scoreboards + automated **Paper-to-Live Graduation Gate** (`STAY_IN_PAPER`, `READY_FOR_LIVE`, or `DEMOTE_TO_PAPER` on live tilt streaks).
- **Lorenzen Personal Commitment Store (`neev_trade_lab/commitment_store.py` + Firestore `commitments`):**
  - Toggleable per-trader commitments (`max_risk_per_trade_2pct`, `no_pre_event_iv_crush`, `no_short_dte_pin_risk`, `daily_max_loss_2r_killswitch`, `limit_orders_only_options`, `written_falsification_required`) checked before every trade.
- **Both Equities & Options:** Long/Short Stock + Long Call, Long Put, Vertical Debit Spread, Vertical Credit Spread, Covered Call, and Iron Condor.
- **Post-Trade Socratic Autopsy & Cross-Mode Trade Memory:**
  - **2×2 Process vs. Outcome Matrix** (`DISCIPLINED_WIN`, `GOOD_PROCESS_LOSS`, `LUCKY_BAD_HABIT`, `PREVENTABLE_LOSS`), **Aligned vs. Overridden Expectancy `E[R]`**, **Repeat Mistake Radar**, and **Socratic Debrief**.

## Quick Start

### Option A — Cloud Run / Node.js Web App (with Google Sign-In & Firestore)
```bash
bun install
bun run build
npm start
```

### Option B — Python Cockpit Connected to Local `neev-director`
```bash
# Terminal 1 (neev-director)
cd ../neev-director
.venv/bin/python scripts/serve_testbed.py --port 8787

# Terminal 2 (Neev Trade Lab Python server)
cd ../OPTIONS-REPOSITORY
python3 -m neev_trade_lab.server --port 8890 --neev-url http://127.0.0.1:8787
```

## Run Full Test Suite (v0.1 + v0.2 + Live `neev-director` Integration)
```bash
../neev-director/.venv/bin/python -m unittest discover -s tests -v
```
