# Staging golden journeys (audit R10)

Browser end-to-end journeys that run against a **real** staging deployment —
no mocked API. The specs in `web/e2e/` (accessibility, role journeys, …) mock
every API response (`page.route`) and prove what a person sees; these specs
prove the deployed stack actually works end to end: real login, real stock
reads, real transfer/count/order writes through the canonical posting paths.

> **Status:** All eight checks passed against a local staging-mode API and
> PostgreSQL. The hosted staging run remains open. See
> `docs/staging-evidence-pack.md` for the result and blueprint coverage.

## Run

From `web/`:

```sh
E2E_WEB_URL=https://<staging-web-host> \
E2E_API_URL=https://<staging-api-host> \
E2E_EXPECTED_RELEASE=<first 12 characters of the staging commit SHA> \
E2E_EMAIL=<staging admin email> \
E2E_PASSWORD=<staging admin password> \
npx playwright test -c playwright.staging.config.js
```

When a URL or test credential is missing, every spec **skips with an explanatory
message** — the default CI run (mocked specs, no staging secrets) stays green.
For a configured run, preflight reads the public `/meta` endpoint on both the web and API origins without credentials.
It requires the explicit staging marker (`INVEXA_ENV=staging`) and the expected release before any journey starts.
The browser must send its API requests to `E2E_API_URL` directly. Use the
same origin for both URLs if staging serves the workspace and API together.
The suite blocks browser service workers and rejects redirects on browser
navigation, browser writes, and direct API calls. Configure the final staging
origins in both variables.
Do not point these at production: the journeys write real records (a one-unit
order is fulfilled; a count is recorded).

For the hosted run, configure a GitHub Actions environment named `staging`.
Store `E2E_API_URL`, `E2E_WEB_URL`, and the fixture location variables as
environment variables. Store the admin and both picker email/password pairs
as environment secrets. Both HTTPS origins must serve `/meta` for the same
staging release. Run **Verify hosted staging journeys** on the branch or tag
whose exact commit is deployed. Before sign-in, the workflow checks that
the database-backed API and its worker are ready for the same release. It
rejects skipped tests and retains counts, duration, and an authenticated
startup measurement in its summary artifact. The startup clock runs from
reload navigation to rendered Command Center data. Set the staging variable
`E2E_ENFORCE_STARTUP_BUDGET=true` once the agreed connection profile is in use
to fail the journey above 2,500 ms. The measurement covers a signed-in
reload with browser request interception enabled.

## Fixture requirements (staging data)

- A user with role **ADMIN** (orders and ad-hoc counts are admin-only;
  operational roles need assignments this pack does not create).
- At least **two locations** visible to that user (transfer source + destination).
- At least one location with **stock on hand ≥ 2 units** for some lot
  (journeys discover it via `GET /api/v1/stock/:locationId`; they skip with a
  clear message when no stocked row exists).
- The API must be DB-backed for the fulfil-decrements-stock assertion to be
  meaningful (reservations are DB-only).

Transfers, counts and fulfilled orders create staging records. Keep them as evidence. Use dedicated fixture locations, with no concurrent stock activity during the journey.

## The journeys

| Spec | Journey | Proves |
|---|---|---|
| `01-login.spec.js` | login | Wrong password → 401; right password → token + company-scoped user; browser sign-in works; the stored session never contains a refresh credential |
| `02-stock-check.spec.js` | stock check | `GET /stock/:locationId` rows satisfy `available = onHand − reserved`; the stocked item is findable via item search and its detail names the location |
| `03-transfer.spec.js` | transfer from assignment to corrected cartons and QC receipt | Two eligible pickers exercise assignment and over-pick checks. A Warehouse Manager holds the shipment, verifies a replacement label and dispatches it. The destination checklist and damage photo precede receipt. The correction and receipt replays preserve source, transit, destination, and quarantine balances. |
| `04-count.spec.js` | count conflict, submission and replay | At `E2E_COUNT_LOCATION`, a stale revision creates no count, the original count ID is returned on replay, changed quantity is rejected, and exactly one count is recorded with unchanged book stock. The browser check opens Stock counts. |
| `05-order-fulfil.spec.js` | signed marketplace delivery, fulfilment, return and refund | Replaying a signed delivery keeps one order and one reservation. Fulfilment deducts one unit, the return restores it once, and concurrent finance requests record one refund decision. The browser check opens Channel orders. |
| `06-late-import.spec.js` | late import and reversal | At `E2E_IMPORT_LOCATION`, the same rows are deduplicated, one late sale posts, the invalid row is exported, and reversal restores stock without moving the sales checkpoint. |
| `07-purchase-receipt.spec.js` | purchase receipt and putaway | At `E2E_PURCHASE_LOCATION`, required quality checks gate receipt, replay posts only once, and stock, quarantine, putaway, report, journal, and audit agree. |
| `08-tenant-isolation.spec.js` | two companies sharing a SKU | Both companies find and adjust their own fixture. Foreign item detail and adjustments return 404, and each audit export contains only its own adjustment. |
| `09-studio-release.spec.js` | reviewed Studio release and rollback | A separate company admin approves the report-only change. Publishing updates its workspace runtime only, and rollback restores the previous runtime. |

## Transfer settings

Set `E2E_PICKER_EMAIL`, `E2E_PICKER_PASSWORD`, `E2E_SECOND_PICKER_EMAIL`, and
`E2E_SECOND_PICKER_PASSWORD` for two distinct warehouse pickers in the staging
company, both assigned to `E2E_TRANSFER_SOURCE`. Set
`E2E_WAREHOUSE_MANAGER_EMAIL` and `E2E_WAREHOUSE_MANAGER_PASSWORD` for a
Warehouse Manager in the same company, with access to both transfer locations.
Set `E2E_TRANSFER_SOURCE` and `E2E_TRANSFER_DESTINATION` to distinct dedicated
location IDs. The first qualifying stocked source lot needs at least four
available units, a scannable item code, and an active receipt checklist.
The journey uploads a fixture damage photo and records passing checks for
the good stock. It skips with a configuration message if credentials or
location IDs are missing.

Set `E2E_COUNT_LOCATION` to the dedicated staging location for the count journey. It needs a stocked lot without a pending count by the test admin. The count is retained with its original receipt.

Set `E2E_MARKETPLACE_CONNECTOR_ID` to an active, dedicated Flipkart connector owned by the staging test company. Set its signing key in the staging environment secret `E2E_MARKETPLACE_SECRET`. Set `E2E_MARKETPLACE_SKU` to a dedicated item with at least two available units in a lot at `E2E_ORDER_LOCATION`. Stock this SKU only at that location so the connector consistently routes the order there. The order, return, and refund decision are retained. If the company requires a quality check, the test records a passing inspection on the fixture return before restocking.

Set `E2E_IMPORT_LOCATION` to a dedicated staging store with an existing sales
checkpoint and a lot with at least two available units. Keep the batch, row
errors, and reversal journal as evidence. A failed run after commit can leave
the fixture changed until the batch is reversed through the normal API.

Set `E2E_PURCHASE_LOCATION`, `E2E_PURCHASE_ITEM`, and `E2E_PURCHASE_SUPPLIER`
to a dedicated warehouse, item, and active supplier in the staging company.
The warehouse needs an active putaway bin. Use an item covered by an active
receiving checklist, and a fixture where the staging admin can approve the
test order of 20 units at a unit cost of 1. The journey retains its purchase
order, lots, quarantine, and movement evidence.

Store `E2E_SECOND_COMPANY_EMAIL` and `E2E_SECOND_COMPANY_PASSWORD` as staging
environment secrets for an admin in a different test company. Set the shared
`E2E_SHARED_SKU` variable to a dedicated SKU present in both companies. Each
needs an available lot with at least two units and permission to post an
adjustment. The journey restores both stock totals and retains the audit rows.

For Studio, set `E2E_STUDIO_COMPANY_ID` to that dedicated second company's ID.
Store `E2E_CONTROL_EMAIL` and `E2E_CONTROL_PASSWORD` as staging environment
secrets for a platform operator who can publish for that company. Use distinct
platform operator and reviewer accounts, enable `REQUIRE_STUDIO_RELEASE_REVIEW`
in the staging API, and start with no unrelated draft edits or scheduled release.
The journey retains the publication, review, and rollback history.


## Six-store performance verification

Use the **performance** option of **Verify hosted staging journeys** on the exact deployed candidate. The job checks API and worker readiness before sending fixture credentials. The staging company needs at least 20,000 catalogue items and assigned store-worker accounts across six store locations.

Set `E2E_PERFORMANCE_ROSTER` in the GitHub `staging` environment to a JSON array of exactly 100 objects with `accessToken` and `locationId` fields. Use short-lived access tokens obtained by signing in as distinct synthetic store workers on staging. Each token must still have at least three minutes remaining at job start. Keep the roster in the staging secret and issue it again when tokens expire.

The profile sends one authenticated bootstrap, one item-search page, and one blind-count workspace read per actor. It spaces the requests at least 350 ms apart, measures complete JSON response latency, and stops on rate limiting. It records fixture size, response coverage, errors and latency percentiles under `staging-performance-<sha>`. Each scenario needs 100 successful actors and p95 at or below 500 ms. Reported requests come from a single paced runner with 100 authenticated sessions. Capture browser startup with `E2E_ENFORCE_STARTUP_BUDGET=true` in the journey suite. Use the agreed connection profile for acceptance.
