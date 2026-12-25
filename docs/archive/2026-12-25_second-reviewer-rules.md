# Archive - second-reviewer rules

Retired by the founder on 2026-12-25. History, not current state.

---

Full tier is auth, HttpGuard, `admin_token`, keys, custody, unseal, FreeRoute routing, prove-host redeploys, and #135. The order is PR Bot CLEAR, then Security YES, then PR Bot undrafts and squashes (`--match-head-commit`), then R-0003 (Estate Verify) and Gating on the merge SHA, then a prove-host redeploy only with founder GO. A head move voids the CLEAR and Security YES.

Merge on CI 9/9 plus one second-model AGREE that names the model family. R-0003 and Gating run after the merge. Revert immediately if they fail.
