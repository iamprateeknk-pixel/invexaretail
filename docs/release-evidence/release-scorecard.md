# Release scorecard (Week 20 gate) - state as of 2026-10-07 (see plan-10of10-tracker.md for the item-level status)

**Recommendation: NO-GO.** Only the human owner can approve production; this page records why the gates are not yet green.

| Dimension | Pass condition (guide) | State | Blocking evidence still needed |
|---|---|---|---|
| Data integrity | Zero unexplained stock delta; all mutation paths canonical | **Mostly met** | Reconciliation 11/11 explained, 0 mismatches after the opening-journal backfill; no Float money fields; concurrency suites green. Still open: some legacy stock-write call sites remain allowlisted (`docs/inventory-posting-coverage.md`) |
| Security | No P0/P1 auth/tenant issue; replay/isolation suites pass | **Met in code** | Tenant sweep closed ~20 cross-company leaks, each with a negative test that fails on the old code; 2FA, lockout, non-enumerating OTP, one-time handoff codes. Dependency exceptions are owned and expire 2026-12-31 |
| Reliability | Backup/restore, migration rollback, worker replay pass | Partial | GitHub Actions verified disposable backup/restore, API image rollback, and pending event delivery during worker image rotation. Managed staging recovery remains open. |
| Performance | Common API p95 ≤ 500 ms and workspace startup ≤ 2.5 s at the agreed load | Partial | Local read probe at 20,000 items measured p95 ≤ 163 ms on four endpoints. Three local authenticated reloads with the real API measured 415–538 ms. The staged performance job can verify 100 distinct store workers and six stores against a 20,000-item fixture. The managed run and agreed browser connection profile remain open. |
| UX | Five golden journeys pass desktop/tablet/mobile + keyboard | Partial | The pull-request browser gate runs Playwright. See G07 for workspace recovery evidence. Managed staging and observed usability sessions remain open. |
| Mobile | Signed build, secure storage, real offline DB, sync recovery | Partial | Encrypted SQLite with a device-local key and tested queue migration. Android and iOS schedule network-constrained replay for eligible commands. Scheduled replay on signed physical devices and device acceptance remain open. |
| Observability | Trace, logs, SLO alerts, business reconciliation visible | Partial | Reconciliation, sync health and outbox SLOs queryable and pushed to `ALERT_WEBHOOK_URL` (tested); no collector, hosted dashboard or configured destination |
| Documentation | README, ADRs, API, deploy, rollback, incident docs current | Mostly met | Canonical runbook with rollback and incident handling, evidence package, tracker; OpenAPI lists every served operation (264); 45 are fully specified, the rest path-only |
| Governance | Protected main, review gates, evidence, release owner | Unverified | Branch protection, required reviewers, signed tag and SBOM cannot be checked from the repository |
| Operations | Canary and rollback exercised; 30-day review scheduled | **Not done** | Disposable recovery rehearsals passed. Canary, managed staging rollback, and scheduling the review require release coordination. |

## Six-store API fixture rehearsal

A loopback Express harness mounted the real API routers from `a8bdeb89b15e` and authenticated 100 distinct synthetic store workers. Disposable PostgreSQL held 20,000 SKUs, 120,000 stock rows and 300 count assignments across six stores. The local harness supplied the release and readiness responses. Requests were spaced at least 350 ms apart.

| Read path | Successful actors | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| workspace-bootstrap | 100/100 | 33.0 ms | 41.2 ms | 60.1 ms |
| item-search | 100/100 | 24.9 ms | 29.0 ms | 38.2 ms |
| blind-count-workspace | 100/100 | 56.5 ms | 70.6 ms | 114.0 ms |

All 300 fixture reads succeeded. Managed staging, browser startup on the agreed connection, and signed-device acceptance remain release gates.

## Five golden journeys (guide) - automation state

| # | Journey | Automated evidence today |
|---|---|---|
| 1 | PO receipt -> lot -> accepted stock -> audit/report agreement | Unit/HTTP coverage of PO receive; no end-to-end reconciliation run |
| 2 | Transfer with short/damaged receipt -> QC -> source/in-transit/destination reconciliation | Transfer HTTP tests; reconciliation not asserted |
| 3 | Blind count offline -> conflict -> recount -> approve -> post once | Assignment + contract logic tested; no mobile/server E2E |
| 4 | Marketplace order replayed twice -> one order, one reservation, reconciled return/refund | Replay -> one order and cross-tenant rejection tested (memory mode); return/refund leg not covered |
| 5 | Overlapping IDs across two tenants -> zero cross-tenant access | Item repository (5,200 items) and seven route-slice Postgres suites |

## Update 2026-10-07 (checklist completion)

The full evidence is in [release-candidate-evidence.md](release-candidate-evidence.md); item-level status is in
[plan-10of10-tracker.md](plan-10of10-tracker.md). What changed since the table was first written: every code-level item in the plan's
section 20 checklist now has evidence in the repository, and what remains is verification that needs devices, a staging stack or people
(Android golden journeys, usability tests, a production-like load run, a managed restore and rollback drill, configuring the alert destination).

**Recommendation: NO-GO until those are done** - a smaller, better-defined gap than before, with every remaining item named and owned.

## Exceptions register

None approved. The two dependency-audit exceptions in `docs/security-gates.md` are *proposed* and need an owner and an expiry sign-off.

## Enterprise 2.0 blueprint journey evidence

See the [December 2026 blueprint audit](enterprise-2.0-blueprint-audit.md) for the current screen inventory, CI baseline and remaining development and release gates.

The blueprint requires all ten journeys to pass against the hosted staging
candidate. The local, CI, and component evidence below leaves that release
gate open.

- **G01 · Purchasing.** A staging-mode API rehearsal used PostgreSQL to create and approve a purchase order, enforce the receiving checklist, replay a partial receipt, quarantine failed goods, confirm scanned putaway, and reconcile stock, report, journal and audit. The hosted workflow now includes the journey. Managed staging execution remains open. [Purchase-order suite](../../api/src/routes/catalog-procurement-purchase-orders.postgres.test.ts) · [Staging purchase journey](../../web/e2e/staging/07-purchase-receipt.spec.js)
- **G02 · Transfers.** The [staging-mode rehearsal](../staging-evidence-pack.md#r10--golden-journeys) rejected a competing picker and an over-pick and reconciled the short and damaged receipt across stock and transit.
- **G03 · Stocktake.** The PostgreSQL suite verifies whole-piece posting and a separate offline weight count that allocates 8.375 kg across two lots. It verifies replay across sales, self-review rejection, and a blind recount that posts exactly one fractional adjustment after independent approval. The local staging-mode API rejected a stale revision without saving a count and verified that replay returned one receipt with unchanged book stock. Native device replay and the full managed staging journey remain open. [Canonical posting suite](../../api/src/lib/persistence-canonical-posting.postgres.test.ts) · [Staging count journey](../../web/e2e/staging/04-count.spec.js)
- **G04 · Orders.** The staging-mode API journey passed against local PostgreSQL from signed Flipkart delivery and replay through one reservation, exactly-once fulfilment, inspected return, one restock and one audited refund decision across concurrent requests. Managed staging and signed marketplace delivery through its public ingress remain open. [Staging order journey](../../web/e2e/staging/05-order-fulfil.spec.js) · [Marketplace suite](../../api/src/routes/marketplace-webhook.postgres.test.ts)
- **G05 · Tenant isolation.** The full staging-mode API rehearsal verified that two companies with the same SKU find and adjust only their own stock. Foreign and missing item detail now return the same 404. The rehearsal verified both companies' audit exports and restored both stock totals. The PostgreSQL suites also cover report policy and SSE isolation. Managed staging execution remains open. [Staging isolation journey](../../web/e2e/staging/08-tenant-isolation.spec.js) · [Combined API fixture](../../api/src/routes/reports-studio.postgres.test.ts) · [SSE location isolation](../../api/src/routes/events-scope.postgres.test.ts)
- **G06 · Control Studio.** A local staging-mode rehearsal used separate platform operator and company reviewer accounts. It proved that a report remains hidden while in draft, appears for the intended company after review and publish, and disappears on rollback. The other company's runtime stayed unchanged. Integration suites cover the six configuration sections and purchase approval continuity across rollback. Managed staging execution remains open. [Staging Studio journey](../../web/e2e/staging/09-studio-release.spec.js) · [API integration test](../../api/src/routes/runtime-config.http.test.ts) · [PostgreSQL integration test](../../api/src/lib/saas/control-plane-repository.postgres.test.ts)
- **G07 · Workspace recovery.** Browser tests verify recovery from a missing page asset, failed sign-in transport, and failed session refresh. The item adjustment journey retains the form and idempotency key after a lost response. The local staging rehearsal verifies same-user refresh with a real cookie. The combined hosted failure matrix remains open. [Workspace recovery](../../web/e2e/role-journeys.spec.js) · [Adjustment retry](../../web/e2e/item-stock-detail.spec.js) · [Local rehearsal](../staging-evidence-pack.md#r10--golden-journeys)
- **G08 · Native offline.** SQLite tests verify that queued commands and conflicts persist across reopen. Hosted CI validated the Android APK and AAB, launched the verified APK offline on an Android emulator, launched development builds on iPhone Simulator and Windows, packaged an unsigned iOS IPA, and exercised Windows silent install and uninstall. Local staging builds embedded test origins in the Windows binary and in the APK for all three Android architectures. On main at `191436e`, the [Android release workflow](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46923544086) verified the signed APK and AAB and uploaded `InvexaRetail-Android-1.3.4`. The emulator launch step was skipped in that signed run. On main at `49d016e`, [iOS packaging](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46817755309) uploaded an unsigned IPA and [Windows packaging](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46817755157) passed silent install and uninstall with both signing steps skipped. After the Flutter lockfile repair on `c970618`, [Android](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/47529139306) again verified both release signatures, [iOS](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/47529139305) uploaded an unsigned IPA, and [Windows](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/47529139488) passed silent install and uninstall. Signed iOS and Windows packages and offline recovery against managed staging on physical devices remain open. [SQLite tests](../../mobile/test/drift_store_test.dart) · [Native startup logs and device criteria](../../mobile/SETUP.md#signed-staging-device-acceptance) · [iOS packaging](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46361982368) · [Windows packaging](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46361982281)
- **G09 · Deployment and rollback.** Hosted CI on `78e29bc` verified disposable backup/restore, rollback, and roll-forward. Each of the three worker starts delivered pending work and preserved prior delivery records. The API rehearsal reconciled two transfer receipts, two stock movements, eight destination units, and 63 unchanged migration records. On `55b6699`, [main CI](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/47531218913/job/145708619404) passed fresh migration, upgrade and backup restore, then repeated API and worker image rollback and roll-forward against disposable PostgreSQL. Managed staging restore, rollback, and reconciliation remain open. [Hosted recovery rehearsal](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46265736625/job/141355173982)
- **G10 · Imports.** The PostgreSQL suite reconciled 10,000 rows and verifies duplicates, invalid rows, late-bill posting, reversal, and an unchanged checkpoint. A local staging-mode rehearsal exercised the same import through the HTTP API and worker. It verified duplicate upload, partial commit, rejected-row export, replay of the reversal receipt, restored stock, and an unchanged checkpoint. The hosted workflow now includes this journey. Managed staging execution remains open. [PostgreSQL import suite](../../api/src/lib/import-commit-service.postgres.test.ts) · [Staging import journey](../../web/e2e/staging/06-late-import.spec.js)

## Owner sign-off (to be completed by the human owner)

All P0/P1 closed or rejected: **No** · Invariants proven: **No** · Ten blueprint journeys pass on the managed staging candidate: **No** · Managed restore, rollback, and canary rehearsed: **No** · Signed native device matrix: **Pending** · Managed staging host approved: **Pending** · Go decision: **No-go**.
