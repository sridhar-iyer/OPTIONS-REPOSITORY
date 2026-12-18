# Neev Trade Lab v0.2 — Proof-Carrying BrokerAdapter, PAPER ⇄ LIVE Dual-Mode & Commitment Store Spec

## 1. Core Architectural Thesis

Ordinary broker adapters are thin REST wrappers (`strategy -> POST /orders -> broker`) that execute bugs, fat-fingers, uncollared spreads, and emotional tilt without objection.

**Neev Trade Lab v0.2** introduces a **Proof-Carrying Execution Gateway** rooted in Philosophy and Theory of Logics: **no order can be emitted to any broker venue without a sealed, tamper-evident `OrderProofEnvelope`** verified across six strata:

| Stratum | Philosophical / Logical Foundation | Pre-Wire Enforcement in `BrokerAdapter` |
|---|---|---|
| **$\mathcal{L}_{\text{kb}}$** | Nyāya *Śabda* & *Pratyakṣa* | Venue constraints (paper-only host lock, tick/collar rules, multi-leg spread ratios) declared as explicit axioms. |
| **$\mathcal{L}_{\text{intent}}$** | Kripke Rigid Designators & Speech Acts | Canonical OCC symbol binding, explicit `PAPER` vs. `LIVE` mode binding, and deterministic `client_order_id` idempotency preventing duplicate fills. |
| **$\mathcal{L}_{\text{truth}}$** | Kleene $K_3$, Executable AST & Prakken/Sartor | Missing stops/legs trigger Kleene $\mathbf{U}$ (`INSUFFICIENT_FACTS`) hard pre-wire block; AST math locks exact max loss; qualitative defeaters block IV-crush / pin-risk / illiquid spread entries. |
| **$\mathcal{L}_{\text{dialogic}}$** | Lorenzen Commitment Store & Karl Popper | Checks proposed order + intraday drawdown against the trader's own active **Commitment Store** and attaches a mandatory **Popperian Falsification Predicate** to the order lifecycle. |
| **$\mathcal{L}_{\text{ops}}$** | Toulmin Argumentation & Audit Ledger | Every submitted, blocked, or overridden order carries its `envelope_hash`, Toulmin Warrant, Rebuttal, and execution mode (`PAPER` or `LIVE`) into isolated scoreboards. |

---

## 2. Proof-Carrying `BrokerAdapter` Contract

```python
class BrokerAdapter(ABC):
    venue_id: str
    supports_live_execution: bool = False  # Read-only sync for live venues in v0.2

    def verify_envelope(self, envelope: OrderProofEnvelope, *, allow_override: bool = False) -> None:
        # 1. Cryptographic envelope_hash integrity check (anti-tamper)
        # 2. Kleene K3 check: envelope.kleene_status == "VERIFIED"
        # 3. Lorenzen Commitment Store check: zero unacknowledged commitment contradictions
        # 4. Idempotency check: reject duplicate client_order_id
        # 5. Mode & venue safety check: LIVE mode requires explicit 2-step arming + venue support

    def submit_order(self, plan, verdict, envelope, ...) -> ExecutionReceipt: ...
    def import_fills(self, raw_payload, mode="PAPER") -> list[NormalizedTrade]: ...
```

### Concrete v0.2 Venue Adapters
1. **`PaperLedgerBrokerAdapter`**: Instant local/Firestore paper execution with full `OrderProofEnvelope` verification and idempotency.
2. **`ThinkOrSwimBrokerAdapter`**: Multi-leg spread grouping CSV parser (groups simultaneous legs sharing `Exec Time + Symbol + Exp` into `vertical_debit_spread`, `vertical_credit_spread`, and `iron_condor`) supporting both `PAPER` (paperMoney) and `LIVE` (read-only live fill reconciliation).
3. **`AlpacaPaperBrokerAdapter`**: Wraps Alpaca Paper Trading v2 (`paper-api.alpaca.markets` hard-locked) behind `OrderProofEnvelope` verification.

---

## 3. Lorenzen Personal Commitment Store

Traders maintain an explicit, toggleable set of rational commitments:
- `max_risk_per_trade_2pct`: Never exceed 2% equity risk on any single trade.
- `no_pre_event_iv_crush`: Never enter long short-dated options into pre-event IV crush.
- `no_short_dte_pin_risk`: Never hold short option strikes into expiration pin risk.
- `daily_max_loss_2r_killswitch`: Stand aside for the session once daily realized drawdown reaches `-2.0R`.
- `limit_orders_only_options`: Never send uncollared market orders into illiquid option books.
- `written_falsification_required`: Require an explicit Popperian falsification condition before entry.

Any proposed trade contradicting an active commitment emits a typed `CommitmentContradiction` and blocks the `OrderProofEnvelope` unless explicitly overridden with a recorded rationale.

---

## 4. `PAPER ⇄ LIVE` Dual-Mode & Graduation Gate

- **Unmistakable Mode Isolation:** Every plan and trade carries `mode: "PAPER" | "LIVE"`. Switching the cockpit to `LIVE` requires typing `"LIVE"` in a 2-step arming dialog and activates a high-contrast `LIVE CAPITAL` header banner.
- **Separate Scoreboards:** `PAPER` and `LIVE` P&L, Expectancy `E[R]`, and 2×2 Process Matrices are computed strictly separately; Repeat Mistake Radar spans both so habits caught in paper never leak into live capital.
- **Paper-to-Live Graduation Gate (`evaluate_graduation_gate`):**
  - **`DEMOTE_TO_PAPER`** if `LIVE` suffers `>= 2` consecutive `PREVENTABLE_LOSS` trades or breaches the daily `-2.0R` kill-switch.
  - **`READY_FOR_LIVE`** if `PAPER` achieves `>= 10` closed `ALIGNED` trades, `aligned_expectancy_r > 0`, `override_rate <= 20%`, and zero recent tilt losses.
  - **`STAY_IN_PAPER`** otherwise, listing exact remaining milestones to unlock live promotion.
