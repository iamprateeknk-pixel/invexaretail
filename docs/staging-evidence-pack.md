# Staging Evidence Pack — R10 / R12 / R13

The audit's three evidence gaps were never "the code is missing" — they were
"nothing has ever been run against a real deployment":

- **R10** — browser E2E existed only with a **mocked** API (`web/e2e/*.spec.js`
  fulfil every `/api/v1/**` request in the browser). No golden journey had
  ever touched a real backend.
- **R12** — the polling/SSE design (25 s heartbeat, cursor replay, durable
  event log) had never been measured under concurrent load or across a
  reconnect.
- **R13** — the upload boundary (one shared multer instance, 15 MB cap) had
  never been probed with hostile files.

This pack adds the test assets for all three. **None of them has been
executed against staging yet.** What is verified today is narrower and stated
plainly per asset below: file placement follows the repo's existing layouts,
the R12 helper units and the R13 suite's expectations are derived from (and
cross-checked against) the current code, and the R12 harness's pure helpers
have unit tests. The first real runs are the evidence; this document says how
to produce and capture them.

## Asset map

| Gap | Asset | Kind | Runs where |
|---|---|---|---|
| R10 | `web/e2e/staging/*.spec.js` (5 journeys) + `web/playwright.staging.config.js` | Playwright vs real API + real web app | Operator machine / CI job with staging secrets |
| R12 | `api/scripts/sse-reconnect-harness.mjs` (`npm run load:sse`) | Node load + reconnect probe | Operator machine against staging API |
| R13 | `api/src/routes/upload-boundary.http.test.ts` (13 tests) | In-process HTTP suite (real routers, memory-mode seed) | Normal API test run — no staging needed |

## R10 — golden journeys

The five R10 specs cover parts of blueprint G02 (transfer), G03 (count),
G04 (order fulfilment), and G07 (sign-in). The item and stock checks add
read-side evidence. Full staging acceptance also requires the multi-picker
and damaged/short receipt cases, blind offline count with late sale and
approval, marketplace and return/refund replay, and login recovery under
refresh, stale assets, outage, and partial hydration. Those cases remain
open for the integrated staging run. The other blueprint journeys (G01,
G05, G06, G08, G09, G10) have their own release checks outside this R10 pack.

On 2026-11-29, all eight assertions across the five journey specs passed in
27.1 seconds on commit `3199c96`. The rehearsal used Chromium, the real API
in staging mode, a local Vite workspace, and a freshly migrated PostgreSQL 17
database with demo admin and picker accounts. A loopback HTTPS proxy served
the API and workspace on one origin. The browser accepted the rehearsal's
self-signed certificate through a temporary Playwright configuration. The
staging marker and release preflight remained enabled. The transfer, count,
and order checks each verified replay without duplicate posting. Hosted
staging validation remains open.

A follow-up run against `4e97587` passed all four sign-in checks locally.
The new refresh check used the live HttpOnly cookie to renew a stale access
token on reload and verified the browser retained the same user and company.

The expanded transfer journey passed locally against `26a4f1d` with two
eligible demo pickers. The assigned picker completed a three-unit transfer
after the API rejected a competing pick and an over-pick. Receiving one good,
one damaged and one short unit reconciled source, transit, sellable stock and
quarantine. Replaying the receipt made no further change.

The G02 warehouse correction extension passed on the local staging stack
against API revision `d0d64d674906` in 13.7 seconds. The run used a freshly
migrated disposable PostgreSQL 17 database, a real worker, and Chromium
through the loopback HTTPS proxy. Before the run, both readiness endpoints
reported the same revision. The Warehouse Manager held the shipment. The
test proved the legacy dispatcher could not bypass the hold, another source
picker could not open the correction, the old package label became invalid,
and repeating the assigned picker’s correction returned the same new label.
The manager verified that label, dispatched, uploaded a fixture photo and
completed destination QC. Stock reconciled after the short and damaged
receipt and its replay. Hosted staging and physical scanner acceptance remain
open.

On `44c2d31`, all nine staging specs passed together in 30.8 seconds. The
local rehearsal used fresh PostgreSQL fixtures, a dedicated worker, and
loopback HTTPS. Before sign-in, the readiness checks confirmed the staging
marker, database-backed API, and worker on the same release.

On `66a1e13`, the authenticated startup check ran against the real
staging-mode API and disposable PostgreSQL over a loopback HTTPS proxy.
Three repeated Command Center reloads rendered data in 538 ms, 415 ms, and
465 ms with the 2,500 ms threshold enabled. These samples cover the local
fixture and connection. The agreed managed staging connection and dataset
still need measurement.

Run (from `web/`):

```sh
E2E_WEB_URL=https://<staging-web> E2E_API_URL=https://<staging-api> \
E2E_EXPECTED_RELEASE=<first-12-characters-of-staging-commit> \
E2E_EMAIL=<staging admin> E2E_PASSWORD=<staging admin password> \
npx playwright test -c playwright.staging.config.js
```

Without the staging URLs and test credentials every spec **skips with a message**. A configured run
requires the API's explicit staging marker and the matching release before sending credentials.
Fixtures are discovered from the live API (locations, catalogue, first
stocked lot) — no hardcoded ids, no hardcoded credentials. Journeys: login,
stock check, transfer from picker assignment through receipt and replay (see the picker and location settings in `web/e2e/staging/README.md`),
count (with requestId replay guard), order create → fulfil with an exact
on-hand decrement assertion.

**Evidence to capture:** the Playwright HTML report + traces/screenshots of
any failure, the run's env (staging commit SHA), and the annotations the
specs emit (fixture used, transfer status). File the report under
`docs/release-evidence/` following the existing convention there.

## R12 — SSE / polling load + reconnect

The local PostgreSQL 17 rehearsal on 2026-11-29 ran ten subscribers, five
pollers and two demo accounts for 60 seconds against `14c4417`. Each poller
waited two seconds between requests, keeping the default API rate limit in
place. All ten streams received the live event and replayed after reconnect.
The run recorded 20 heartbeats and zero errors across 150 polling requests.
The p95 timings were 664 ms for live delivery, 29 ms for reconnect hello, and
74 ms for polling. These are loopback measurements. Hosted staging remains
open.

The guarded probe was repeated on `44c2d31` on a clean local API process with
default limits. All ten streams received live delivery and replayed on
reconnect. There were 20 heartbeats and zero errors across 150 polls. The p95
timings were 795 ms for live delivery, 81 ms for reconnect hello, and 106 ms
for polling. A prior attempt immediately after the browser rehearsal hit
connection and request limits and produced no latency result.

The request-correlated probe passed against the local staging-mode API built
from `c31e9b4` and backed by disposable PostgreSQL. All ten streams received
the identified live event and replayed the identified missed event. There
were 20 heartbeats and zero errors across 150 polling requests. The p95
timings were 591 ms for live delivery, 34 ms for reconnect hello, and 45 ms
for polling. These measurements cover local API delivery.

Run (from `api/`):

```sh
API_URL=https://<staging-api> LOAD_USERS=admin@x:pass[,user2@x:pass2] \
E2E_EXPECTED_RELEASE=<first-12-characters-of-staging-commit> \
npm run load:sse -- --subscribers 10 --pollers 5 --duration 60 --require-heartbeats --out summary.json
```

The load probe checks the staging marker and exact release before sending
credentials. Requests reject redirects.

For a hosted run, choose **reconnect** in **Verify hosted staging journeys**.
The job uses the staging admin and first picker accounts already configured
for the browser journeys. Both accounts must belong to the fixture company.
The API and worker must report the selected release as ready. Use a separate
run from the browser journeys so the probes do not compete for connection
and request limits. The workflow uploads the reconnect summary.

Pull-request CI also runs a smaller probe through the disposable Compose
stack's Nginx proxy. It checks three subscribers and one poller over 45
seconds and uploads the result as `compose-reconnect-<sha>`.
The first hosted run delivered and replayed the correlated event on all
three streams, with no resets, stream errors, or failed polls across 15
requests. The p95 timings were 526 ms for live delivery, 18 ms for reconnect
hello, and 29 ms for polling. This first run lasted 30 seconds and ended
before the reconnected streams received a heartbeat. The 45-second CI
probe and the 60-second managed staging probe now require a heartbeat
on every reconnected stream.
[Hosted Compose job and artifact](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46294512489/job/141445481069)

The 45-second hosted run passed on `d01728e`. All three subscribers
received the correlated live event, replayed the missed event, and received
a heartbeat after reconnect. All 23 polls succeeded.
[Hosted heartbeat job and artifact](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46295587962/job/141448825853)

Server facts the harness is built around (`src/routes/events.ts`): heartbeat
every 25 s, `retry: 3000`, streams capped at **5 per user** and 2000 total,
reconnect via `Last-Event-ID` replays missed events from the durable log (or
answers `event: reset` when the cursor is stale — both correct). The harness
spreads subscribers across `LOAD_USERS` respecting the per-user cap, times a
mutation → `item.changed` fan-out, then drops every stream, mutates again,
and records per-stream reconnect hello latency and replay-vs-reset outcome.
Both mutations use a unique request ID so unrelated catalog events cannot
satisfy the probe. The harness fails if any requested subscriber cannot run,
misses the live event, or fails to reconnect and receive either the missed
event or a reset. The JSON summary includes poller readings and any
recovery failures and can be saved with `--out`.

**Proposed thresholds — PROPOSED, not measured.** There is no staging
baseline, so these are starting points to ratify or revise after the first
two runs, not facts:

| Metric | Proposed gate |
|---|---|
| Poller error rate (60 s, 5 pollers) | ≤ 1% (harness enforces via `--max-error-rate`) |
| Probe event latency, p95 (mutation → frame on open streams) | ≤ 2 s |
| Probe delivery | 100% of open streams |
| Reconnect hello latency, p95 | ≤ 3 s |
| Missed-event recovery | replay on ≥ 95% of streams; reset acceptable for the rest |
| Heartbeats | ≥ 1 per stream per 30 s window |

**Evidence to capture:** the JSON summary per run (keep the first two runs —
they set the baseline), staging commit SHA, subscriber/poller counts, and
whether the API ran in durable (DB) mode, since replay behaviour differs
between the in-memory bus and the durable log.

## R13 — upload boundary

`api/src/routes/upload-boundary.http.test.ts` runs in the normal suite
(`npm test` in `api/`) — it boots the real core router in-process like
`events.http.test.ts` and needs no staging. It pins, from the code:

- unauthenticated uploads → 401 (both families);
- photo with no file → 400; text/EXE bytes under image names (incl.
  double extension) → 400 by magic bytes; a > 5 MB PNG → 400 (evidence
  cap bites before multer's 15 MB);
- foreign/missing item photo upload → 404 (ownership is indistinguishable
  from absence, by design); auditor role → 403;
- traversal filename is stored as sanitised data, never a path
  (memory storage + DB rows; no filesystem writes anywhere in the flow);
- import preview: non-admin → 403 before the file is read; extension
  allowlist (.xlsx/.xls/.csv only, double extensions fail) → 400;
  unreadable content → 400; a 16 MB file → rejected, no batch staged.

**Evidence to capture:** the suite's CI output. One expectation is
deliberately loose — the oversize status code — because there is **no
MulterError handler in `src/index.ts`** (verified by read): Express's
default error handler answers, expected 500 rather than a clean 413/400.
Pin the exact code in the test after the first run, and treat adding a
multer error handler as a small follow-up fix (it is a code change, so it
is deliberately NOT part of this test-only pack).

## Observations recorded while building this pack (not fixed here)

1. **Oversize uploads get an unhandled 500** (no MulterError middleware).
   Cosmetic for security, noisy for clients and logs — small follow-up.
2. **The shared multer instance has no `fileFilter`** — all type safety
   rests on per-endpoint validation. Today both families validate (photos
   by content, imports by extension + parser), but any future upload
   endpoint that forgets to validate inherits a silent hole. A defence-in-
   depth filter on the shared instance is worth considering.
3. **Photo/evidence persistence requires a database** — in memory mode a
   fully valid photo upload ends in 503 by design. Staging for R10/R12
   must therefore be DB-backed for the evidence to mean anything.
