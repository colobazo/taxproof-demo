# Taxproof — walkthrough demo (synthetic data only)

Static demo of the Taxproof v0.1 tax-reconciliation workspace. Open the live link: https://colobazo.github.io/taxproof-demo/

**Taxproof v0.1 demo — synthetic data, research-grade tax-rule encoding, not a tax opinion.** Four rule points sit with a tax professional for review; the number on TP-D is "tax at stake" on an unmatched sale, not a tax due.

- 8 synthetic clients (TP-A..TP-H), 12 flagged rows, KES 108,974 at stake. All names, PINs and figures are fake.
- Every screen and export carries the disclaimer: working paper for a licensed accountant — not a tax opinion.
- Start here: `#/console` → `#/client/TP-B` → `#/client/TP-B/defence` (Export / Print).
- The app is frozen: it is byte-identical to the build approved on 2026-12-22 (critic APPROVED, 295 verification checks passed). This repo contains only the app files and synthetic seed data — no internal verification or research files.
- No data leaves your browser: all files are local, zero external requests.
