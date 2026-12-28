# Phase 4D1: persisted vehicle search

## Scope and safety

`GET /api/search/vehicles` is a public, read-only API (HEAD is bodyless; other
methods return 405 before authentication). It queries
`active_inventory`, independently of `/api/inventory`, and is mounted before
Clerk middleware to avoid authentication handshakes for public searches.
No frontend shopper flow is changed. There is no upstream client, live fallback,
inventory maintenance, mutation, IndexNow scheduling, or external network call
in the search dependency path. A database failure returns 503.

No geographic search, enrichment, ingestion change, MCP, GPT Actions, ACP,
llms.txt, or external OpenAPI agent integration is included. The workspace's
internal API specification/types are updated; no specification-hosting route
or external agent integration is exposed.

## Complete parameter contract

All parameters are optional except `make` when supplying `entity`. Unknown,
duplicate, empty or malformed parameters return 400, not silently ignored.
The raw query string is bounded to 2048 characters.

| Parameter | Semantics |
|---|---|
| `make`, `model`, `trim` | Trimmed, case-insensitive **exact** identity, 1–80 characters. Letters/numbers, spaces and normal identity punctuation only; no wildcards, arbitrary expressions, or fuzzy matching. |
| `entity` | Existing curated slug, case-insensitive, at most 40 characters; e.g. `m550i`. Requires `make`. Unsupported make/entity combinations return 400. |
| `year` | Exact integer, 1886 through current UTC year + 2. Cannot be combined with either year range bound. |
| `year_min`, `year_max` | Inclusive integer bounds with the same year limits. Reversed ranges return 400. |
| `price_min`, `price_max` | Inclusive dollar bounds, 0–10,000,000, at most two fractional digits. No commas, currency symbols, exponents, NaN or negatives. Reversed ranges return 400. |
| `mileage_max` | Inclusive nonnegative integer odometer miles, 0–10,000,000. |
| `condition` | `new` or `used`, case-insensitive exact match against the persisted value. Other values return 400. |
| `limit` | Integer 1–50; default 20. Excessive values are rejected, not clamped. |
| `cursor` | Opaque base64url token, at most 600 characters. Must retain equivalent normalized filters and the same limit. Expires after 15 minutes from the first page. |

Numeric constraints exclude NULL underlying values. Explicit price constraints
also require positive price: persisted zero/negative prices are treated as
unknown, consistent with existing listing presentation. Known zero mileage is
valid; missing/negative mileage never satisfies a mileage constraint. A missing
year is permitted only when there is no year constraint.

Geographic parameters including `zip`, `zipcode`, `postal_code`, `radius`,
`radius_miles`, `lat`, `lon`, `latitude`, `longitude`, `city` and `state` return a
clear 400 explanation that geography is not supported. No distance approximation
or geocoding is attempted.

## Curated entities: one taxonomy

`findPhase3aEntity` and `phase3aEntityWhere` reuse `PHASE3A_ENTITIES` from
`src/lib/phase3a.ts`. There is no second mapping registry.

- M550i: BMW / 5 Series / **M550i xDrive only**.
- 530i, 540i, M340i, 840i, M850i retain their existing approved model/trim sets.
- Explicit model must agree with the entity model; explicit trim must belong to
  its approved trim set. A compatible trim can narrow an entity search.
- Ordinary 5 Series inventory is not fuzzy-matched into M550i results.
- Search does not inherit SEO page-count thresholds: a single qualifying
  observation can be returned.

## Qualification and freshness

The existing `qualifiedInventoryWhere` is reused: active, `lastSeen` at/after the
configured freshness cutoff, valid VIN and nonblank make/model.
Default freshness remains **30 days**; the existing environment configuration
and its bounds are unchanged. No request reactivates/deactivates records or
changes `lastSeen`, `updatedAt`, or any other persistence value.

Each page evaluates qualification at its own `evaluatedAt` time. No timestamps
are inferred from local persistence activity.

## Response contract

```json
{
  "results": [
    {
      "vin": "1HGCM82633A000001",
      "year": 2021,
      "make": "BMW",
      "model": "5 Series",
      "trim": "M550i xDrive",
      "condition": "used",
      "price": 39999,
      "mileage": 50000,
      "dealerName": "Fixture Motors",
      "dealerCity": "Portland",
      "dealerState": "OR",
      "canonicalUrl": "https://www.autonegotiating.com/vehicle/1HGCM82633A000001",
      "sourceUrl": "https://dealer.example/observed-listing",
      "lastSeen": "2026-10-04T12:00:00.000Z"
    }
  ],
  "meta": {
    "appliedFilters": {
      "make": "bmw",
      "model": "5 series",
      "entity": "m550i",
      "year_min": 2021,
      "year_max": 2023,
      "price_max": 39999.99,
      "mileage_max": 50000
    },
    "resultCount": 1,
    "limit": 20,
    "hasMore": false,
    "nextCursor": null,
    "ordering": "vin_ascending",
    "evaluatedAt": "2026-10-05T12:00:00.000Z",
    "freshnessDays": 30,
    "observationCutoff": "2026-09-05T12:00:00.000Z",
    "inventoryBasis": "indexed_observations",
    "dealerAvailabilityConfirmed": false,
    "coverage": "Persisted observed listings only, not complete dealer inventory. Confirm availability with the dealer. Pages re-evaluate freshness; inventory can change between requests."
  }
}
```

This is an illustrative **offline fixture**, not a production inventory claim.
Missing optional facts are explicit JSON null. VIN/identity values come from the
persisted row; trim/condition are not inferred. `lastSeen` is an ISO observation
timestamp. No `updatedAt`, availability enum or guaranteed dealer-stock assertion
is returned. `resultCount` is the returned-page count, not a full COUNT query.

`canonicalUrl` is the site's uppercase VIN document; `sourceUrl` is only a
persisted absolute HTTP(S) URL without embedded credentials. Relative/unsafe
URLs become null; dealer URLs are never fabricated and sources are never fetched.
A source URL is not automatically a verified dealer-origin link.

Validation errors have the shape:

```json
{"error":{"code":"INVALID_QUERY","message":"year cannot be combined with year_min or year_max."}}
```

429 uses `RATE_LIMITED` plus Retry-After. Concurrency saturation uses
`SEARCH_BUSY`/503; database/timeout/response-validation failures use
`SEARCH_UNAVAILABLE`/503, never a fallback.

## Example requests

```text
/api/search/vehicles?make=BMW&entity=M550i&year_min=2021&year_max=2023&price_max=39999.99
/api/search/vehicles?make=BMW&entity=M550i&year_min=2021&year_max=2023&price_max=40000&mileage_max=50000&condition=used
/api/search/vehicles?make=BMW&model=5%20Series&trim=530i&year=2022&limit=10
/api/search/vehicles?make=BMW&entity=M550i&limit=2&cursor=RETURNED_TOKEN
```

`price_max=40000` includes exactly $40,000; use `39999.99` for strictly under
$40,000. Carry the same filters/limit to the next page.

## Ordering, pagination and resources

- Persisted VIN ascending, using the database column's existing collation.
- Keyset predicate `vin > previous_vin`, not OFFSET; unique VIN is the tie-breaker.
- SELECT at most `limit + 1` (51) records; extra row establishes `hasMore`.
- No full result count, joins, sorts selected by users, dynamic expressions,
  wildcard searches, or enrichment.
- Cursor validates version, VIN, expiry and SHA-256 normalized filter/limit
  scope. Tokens are unsigned pagination state, **not authorization** or a frozen
  database snapshot. Concurrent ingestion can change matching inventory; the
  API does not claim cross-request snapshot consistency.
- Transaction access mode is **read only**, with a connection-local PostgreSQL
  `statement_timeout` of **2,000 ms**, restored on transaction exit.
- At most **four** in-flight searches per process; excess returns 503.
- In-process rate limits: **60 requests/minute per socket/Express IP**,
  **300/minute aggregate**, across valid and invalid requests. IP state is
  bounded to 4,096 entries and opportunistically expired; no scheduled timers.
- Caller-supplied forwarded IP headers are not trusted. Existing proxy trust is
  unchanged; shared proxy peers may share the conservative per-IP allowance.
- These limits are **not distributed across autoscale instances**. There is no
  compatible existing distributed limiter; no new Redis/database bookkeeping
  is introduced. Pool acquisition can still wait on the existing shared pool;
  the 2-second bound is database statement execution, not end-to-end HTTP time.
- No response cache (`Cache-Control: no-store`), deliberately avoiding stale
  qualification or unbounded filter/cursor caches. Revisit only if measured load
  justifies it.

## Index evaluation

No schema, index, migration or ingestion changes. Source inspection confirms:

- VIN primary key supports deterministic keyset ordering.
- `(active, last_seen)` supports the existing freshness qualification.
- `(make, model)` exists, but may not optimize `lower(trim(...))` predicates.

These are a reasonable initial bounded-search baseline, **not** a measured
production query-plan guarantee. Before high traffic/large inventories,
evaluate read-only EXPLAIN plans for common entity/price queries. A normalized
functional/partial composite index may then be justified; report and approve
that separately before migration.

## Verification / production boundary

Search tests execute actual Drizzle SELECT predicates against isolated,
in-memory SQLite fixtures. Only PostgreSQL's VIN-regex operator is adapted.
Read-only transaction configuration and timeout SQL are asserted separately.
External sockets/fetches, inventory writes and scheduling are guarded.
Successful/empty/malformed/paginated/error/capacity paths are covered, including
all six curated entities and the combined 2021–2023 M550i fixture.

`pnpm --filter @workspace/api-server run test:persisted-search` builds and runs
the fixture suite with the offline network hook.

After independent review and publication, `/api/healthz` returned HTTP 200 with
`X-SEO-Read-Safety` exactly matching the approved source fingerprint:

`85a1f2982960258124ab3f442a529ebe1b8e8418357f311a0caf3674fea7373d`

This exact fingerprint is now recorded in the smoke harness's audited allowlist
by explicit user authorization. Unlisted snapshots remain fail-closed, and live
attestation must still match before SEO/VIN requests. Synthetic guard regressions
continue to reject changed/unapproved sources without automatically approving
worktree edits. This audit-metadata update does **not** run production smoke.

No publication, production LIGHT/FULL/legacy smoke, Auto.dev request, IndexNow
submission/bootstrap, or production inventory seeding is authorized by this
implementation. Stop for review.

## Phase 4D2 concerns

Persisted city/state is not coordinate or radius coverage. Coordinates, ZIP,
address, provenance and coverage completeness must be evaluated after separate
approval; do not approximate distance from city/state. Any future enrichment
should reuse already-successful ordinary upstream responses, not trigger paid
calls on search/cache misses. Image licensing and retention also need separate
review. Geography cannot be inferred from the current API's odometer mileage.

## Delivery results

- New persisted-search suite: **26 passing checks**, including nested cases.
- Existing Node regressions: **73 passing checks**.
- Python smoke fixtures: **53 passing checks**, fake transports only.
- Total: **152 passing checks**, zero failures.
- Workspace library/codegen, API and web TypeScript checks: passed.
- API and web builds: passed; existing API bundle-size warnings remain.
- Search boundary counters: external/Auto.dev calls 0, inventory writes 0,
  scheduled work 0, freshness mutations 0.
- Node/Python external-network guards: zero attempted external requests.
- Development API workflow restarted and serving; browser verified the
  ZIP-rejection JSON/400 without a database lookup.
- Actual production HTTP requests during Phase 4D1 implementation/validation: 0.
- Auto.dev calls attributable to implementation/testing: 0.

The existing offline IndexNow suite emits an intentionally simulated HTTP 503
warning while testing rejection handling; no real submission occurs. Existing
homepage `initClerk` logs remain outside this API-only scope.

## Files changed

API source/build:

- `artifacts/api-server/src/lib/persisted-search-query.ts`
- `artifacts/api-server/src/lib/persisted-search.ts`
- `artifacts/api-server/src/routes/persisted-search.ts`
- `artifacts/api-server/src/persisted-search.test.ts`
- `artifacts/api-server/src/app.ts`
- `artifacts/api-server/build.mjs`
- `artifacts/api-server/package.json`

Internal contract and regenerated clients/validators:

- `lib/api-spec/openapi.yaml`
- `lib/api-client-react/src/generated/api.ts`
- `lib/api-client-react/src/generated/api.schemas.ts`
- `lib/api-zod/src/generated/api.ts`
- `lib/api-zod/src/generated/types/index.ts`
- `lib/api-zod/src/generated/types/persistedVehicle.ts`
- `lib/api-zod/src/generated/types/persistedVehicleSearch.ts`
- `lib/api-zod/src/generated/types/searchVehiclesCondition.ts`
- `lib/api-zod/src/generated/types/searchVehiclesParams.ts`
- `lib/api-zod/src/generated/types/vehicleSearchError.ts`
- `lib/api-zod/src/generated/types/vehicleSearchErrorError.ts`
- `lib/api-zod/src/generated/types/vehicleSearchFilters.ts`
- `lib/api-zod/src/generated/types/vehicleSearchFiltersCondition.ts`
- `lib/api-zod/src/generated/types/vehicleSearchMetadata.ts`
- `lib/api-zod/src/generated/types/vehicleSearchMetadataInventoryBasis.ts`
- `lib/api-zod/src/generated/types/vehicleSearchMetadataOrdering.ts`

Verification/documentation:

- `scripts/offline-network-guard.mjs`
- `scripts/test_production_seo_smoke.py`
- `docs/phase4d1-persisted-vehicle-search.md`
- `.agents/memory/ai-discovery-quota-boundaries.md`

The user-provided attachment is not an implementation-authored file.
