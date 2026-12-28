# Market-comparison Deal Score MVP

## Scope and preflight

This is a presentation-only estimate on the existing public `/vehicle/:vin`
detail page. It uses the existing persisted `active_inventory` observations.
There is no new endpoint, upstream client, cache, score storage, schema/index
change, ingestion change, job or migration. Listing cards/directories do not
request scores, avoiding an N+1 query pattern.

Preflight sources:

- `lib/db/src/schema/index.ts:130–160`: available identity, asking price,
  mileage, condition and observation clocks; no verified mechanical configuration,
  geographic point or currency column.
- `artifacts/api-server/src/lib/inventory-qualification.ts:4–26`: default
  30-day configurable freshness, active state, valid VIN and nonblank make/model.
- `artifacts/api-server/src/lib/inventory-index.ts:104–199,250–299`: existing
  successful-ingestion upsert and stale lifecycle. This code is unchanged.
- `artifacts/api-server/src/lib/persisted-search.ts:9–79`: explicit projection,
  read-only transaction, VIN pagination, observation/coverage disclaimer.
- `artifacts/api-server/src/lib/persisted-vehicle-page.ts`: existing persisted
  VIN lookup/renderer, now with an optional isolated comparison operation.
- `artifacts/api-server/src/lib/phase3a.ts` and `phase3b-year.ts`: existing
  curated directory selection. No scoring is added to these paths.

The Phase 4D3 optional-specification proposal remains untouched and blocked on
its separate evidence/permission questions. Scoring does not depend on it.

## Eligible targets and comparables

Targets must meet existing qualified inventory rules plus score-specific data
quality requirements: finite positive numeric asking price, recognized condition
(`new`, `used`, `certified`, or `cpo`), valid integer model year (1886 through
evaluation year + 1), nonnegative finite mileage and a nonblank trim. For this
score, placeholder trims `unknown`, `n/a`, `na`, `not specified`, and
`not provided` are ineligible. This is a conservative scoring policy, not a
claim about provider deletion/placeholder semantics. Future-dated observations
are also score-ineligible. None of these additional scoring checks changes
inventory/page/search qualification.

Comparable selection:

1. Existing active/fresh/qualified persisted observations only.
2. Exact make, model, trim, model year and condition after lowercasing and
   trimming strings; punctuation/designations are not stripped.
3. No nearby-year expansion, trim broadening, drivetrain inference, or mixing
   CPO labels with ordinary used/new labels. Insufficient results stay insufficient.
4. Mileage within `max(5,000 miles, target mileage × 20%)`, inclusive.
   Lower bound is clamped to zero. Missing/invalid mileage is excluded, not
   imputed; a missing target mileage prevents scoring. Zero mileage is valid.
5. Valid positive asking prices; exclude the target VIN; unique VINs only.
6. At least **five** qualified comparable VINs. `active_inventory` is VIN-keyed;
   the pure evaluator also deduplicates case-insensitively. Conflicting duplicate
   test inputs resolve by newest observation, then lower price/mileage, independent
   of input order. Production data does not acquire a new deduplication lifecycle.

Actual criteria and comparable count appear in the detail section. There are no
invented dollar adjustments for year, trim, mileage, condition or geography.

## Benchmark and data-quality gates

Sort only the bounded comparable prices. Median is the middle value for odd
samples, or arithmetic mean of the two middle values for even samples. General
quantiles use linear interpolation at index `(n - 1) × fraction`.

Define:

```
M = median comparable asking price
P = target asking price
d = 100 × (P - M) / M
```

The benchmark includes all eligible retrieved comparables, not a favorable
subset. An isolated outlier does not mechanically set the median. Two additional
conservative gates prevent unreliable numeric output:

- If `(Q75 - Q25) / M > 0.25`, return insufficient data (wide middle-price
  dispersion). Exactly 25% is allowed.
- If `abs(d) > 50`, return insufficient data and request pricing/configuration
  verification. Exactly ±50% is allowed.

These are **engineering policy thresholds**, not proven confidence intervals,
statistical significance tests or validated market adjustments.

## Exact scoring formula and thresholds

```
score = Math.round(clamp(50 - 2 × d, 10, 90))
```

This uses a 0–100 scale but deliberately issues only 10–90, avoiding unsupported
0/100 certainty. There are no bonuses for a low absolute price.

| Relative asking price `d` | Score |
|---:|---:|
| −20% or lower, subject to the −50% validity gate | 90 |
| −10% | 70 |
| −5% | 60 |
| 0% | 50 |
| +5% | 40 |
| +10% | 30 |
| +20% or higher, subject to the +50% validity gate | 10 |

Within the clamps, each percentage point below the median adds two points;
each percentage point above removes two points. Round first, then assign labels:

| Rounded score | Label |
|---:|---|
| 65–90 | Below comparable median |
| 36–64 | Near comparable median |
| 10–35 | Above comparable median |

Labels intentionally describe asking-price position, not “a great vehicle,”
investment quality, verified savings or a guaranteed good deal.

## Confidence and insufficient data

All numeric results require exact year/trim/condition and complete usable
price/mileage data:

| Evidence | Confidence |
|---|---|
| 5–9 comparable VINs | Low |
| 10–500 VINs and target + every comparable observed within seven days, inclusive | Moderate |
| 10–500 VINs with any older qualified observation | Low |

There is **no High** classification: configuration, damage history, currency
provenance, local market coverage and actual sales are not independently verified.
These labels are policy descriptions, not calibrated probability estimates.

Insufficient output has `score: null`, a reason, actual criteria when known,
and the available comparable count when measurable. It renders **“Not enough
market data”**, never a zero score. Unknown counts (invalid target/query failure/
capacity) remain unknown instead of being fabricated as zero.

## Query safety and failure handling

### Default-off activation gate

`DEAL_SCORE_ENABLED` must be exactly `true` to enable scoring. Missing, empty,
false, differently cased or otherwise invalid values disable it. No environment
setting is changed by this implementation. The helper reads process-local
configuration on each invocation; it does not contact a configuration service.

When disabled, the VIN handler skips its scoring callback and omits the optional
score section, preserving the existing page and its persisted target lookup.
The query entrypoint independently returns `score: null` with an explicit
disabled reason before admission or transaction creation. There is no comparison
connection or SQL, no fabricated count, zero score or valuation.

This is not a restart-free operational kill switch. Externally changing an
environment setting does not update an already-running Node process; assume a
controlled restart is required. Current API startup runs unrelated Stripe
migrations/backfill and must not be invoked merely to toggle scoring without
separate approval. Disabling affects newly admitted work, not in-flight queries.
No remote control endpoint, polling, or cancellation mechanism is introduced.

`deal-score-query.ts` performs at most one additional comparison SELECT per
eligible, explicitly enabled VIN detail request, in a read-only transaction with connection-local
`statement_timeout = '2000ms'`. Predicates apply qualification, exact identity/
condition/year, target exclusion, positive price and mileage band **before**
case-insensitive VIN grouping and `LIMIT 501`.

Target exclusion uses `upper(vin)` with `"C"` collation. PostgreSQL `DISTINCT ON`
uses that same key, after all eligibility predicates, and orders each group by
newest observation, lower price, then lower mileage. Raw VIN under `"C"` collation
breaks otherwise score-equivalent ties deterministically. LIMIT applies after
deduplication: the overflow probe counts 501 distinct comparable VINs, not raw
case variants. The evaluator remains unchanged as an additional defensive check.

- Maximum usable group: 500. The 501st row detects overflow. Overflow means
  insufficient data, not scoring the first 500 VINs. Count is marked as a lower
  bound, not advertised as the full group size.
- Maximum four concurrent comparison operations per process. At capacity, the
  page shows an explicit temporary-unavailability reason; it does not queue a job.
- Database errors/timeouts produce a logged warning and unavailable score while
  preserving the otherwise valid VIN page. Target lookup failures retain their
  preexisting 503 behavior.
- No background work, retries, cache, materialization, refresh, price feed,
  Auto.dev fallback, IndexNow scheduling or observation-clock mutation.
- No caching means no stale cached-score invalidation problem. Results may change
  as observed inventory changes; there is no cross-request frozen snapshot.
- Same input observations/evaluation time produce the same result.

The statement deadline is not a measured end-to-end latency guarantee. Normalized
identity predicates may scan rows; normalized VIN grouping and representative
ordering may add sorting and work before LIMIT. Existing raw VIN/make/model
indexes do not directly cover these expressions; the active/last-seen index may
assist filtering, subject to planner decisions. No speedup is claimed and no
geographic or functional index is assumed.
The bounded result, timeout and admission cap limit exposure, but representative
query-plan/coverage analysis needs separate authorization before publication.
No production query or EXPLAIN was performed.

## UI and compatibility

The existing VIN HTML page adds one responsive Deal Score section with numeric
score/label, asking price, comparable median, percentage difference, count,
confidence, actual selection rules and limitations. It reuses the current page
typography/colors/card styling and adds no images, client-side scripts, external
fonts or network dependencies. Dynamic text is escaped.

Scores are **not** added to JSON-LD, directory pages, listing cards, saved listing
data or API responses. Phase 4D1 runtime files, OpenAPI contract, exact response
fields/filters, VIN ordering/cursors, 15-minute expiration, rate/concurrency
limits and two-second query timeout are unchanged. No schema/index changes.

## Known limitations and blockers before publication

- Observations are neither complete dealer inventory nor confirmed availability.
  Default 30-day qualification can include listings no longer for sale.
- Exact trim/year/condition and mileage selection reduce obvious differences;
  they do not verify engine, drivetrain, body configuration, options, damage,
  fees, title status, certification or the correctness of upstream labels.
- Price/mileage units inherit existing USD/miles conventions; no currency
  verification/conversion or geographic adjustment is invented.
- Existing persisted prices are rounded integer asking prices, not sale prices.
- Missing trim, mileage or small inventory cohorts can make coverage low.
  Actual coverage/performance was not measured against any live database.
- The existing API entrypoint (`artifacts/api-server/src/index.ts`) invokes
  Stripe migrations and `syncBackfill()` during startup. It was deliberately
  **not restarted**, because that would introduce unrelated migration/external
  side effects. Changing that startup behavior is outside this feature.
- No publication, production attestation or production smoke is authorized.
  The source/build fingerprint changes; existing audited smoke approvals must
  remain fail-closed until independently reviewed. No allowlist was changed.

## Offline verification and future calibration

Run from repository root after authorization for local testing:

```
pnpm --filter @workspace/api-server run build
cd artifacts/api-server
node --import ../../scripts/offline-network-guard.mjs --test \
  ./dist/deal-score.test.mjs ./dist/persisted-search.test.mjs \
  ./dist/persisted-vehicle-page.test.mjs ./dist/seo-read-safety.test.mjs \
  ./dist/phase3a.test.mjs ./dist/phase3b-year.test.mjs ./dist/indexnow.test.mjs
```

The build bundles, but does **not execute**, the bootstrap/server entrypoints.
Network guard rejects external sockets/fetches; fixture HTTP is loopback only.
Deal Score tests now compile the actual PostgreSQL DISTINCT ON query without
executing it, use pure evaluator fixtures for expected VIN representative and
overflow behavior, and invoke handlers directly without listeners. SQLite is
not used to emulate DISTINCT ON or asserted as PostgreSQL validation. Database
boundaries are mocked. Other regression suites include loopback listeners and
are not part of a no-listener verification run. No PostgreSQL fixture seeding or
actual search-engine submission is involved.

Tests cover medians/percentages, formula and label boundaries, invalid prices,
target/duplicate exclusion, exact identity/year/trim/condition, mileage,
four/five minimum, 500/501 cap, dispersion/outliers, freshness, confidence,
determinism, immutable clocks, direct VIN-handler presentation/read safety,
SQL timeout/transaction mode, concurrency/recovery, default-off gates and failure
presentation. Existing listener-based VIN GET/HEAD regressions remain separate.
Existing Phase 4D1 runtime and policy files remain unchanged.

### Evidence still required before runtime approval

Use a separately authorized representative non-production PostgreSQL environment
or provenance-documented snapshot. Record PostgreSQL version/collation, existing
schema/indexes/statistics, size and cohort distribution. Execute distinct-on
correctness cases for target/case exclusion, tied representatives and 500/501
distinct groups; compilation and evaluator fixtures are not execution evidence.

Inspect EXPLAIN and, only with authorization, bounded EXPLAIN (ANALYZE, BUFFERS).
Measure examined/filtered rows, estimates, index use, sort memory/spill and
buffers across empty, sparse, common and overflow groups. Measure connection
acquisition, statement, transaction and end-to-end latency, plus Phase 4D1 search
latency/errors/pool waits with scoring off versus on under bounded load. Agree
latency and search-regression budgets before declaring a pass. Acquisition and
end-to-end deadlines, cancellation and cross-instance admission remain unresolved.
Keep scoring off until separately reviewed evidence and activation approval.

For calibration, first obtain separately approved representative, provenance-
documented observations or independently reviewed outcome evidence. Evaluate
coverage, false equivalence, subgroup bias and sensitivity before changing
coefficients/gates. Transaction-price calibration requires actual licensed sale
evidence; asking prices cannot substitute. Record policy changes and update
boundary fixtures; never tune a cohort until a particular vehicle scores well.
