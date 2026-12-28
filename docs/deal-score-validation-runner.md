# Deal Score validation: offline implementation stage

## Scope

The standalone runner is offline-only. It contains no identity, PostgreSQL
correctness, performance or search-impact implementation. Supplying configuration
cannot enable such a phase. Future database access requires separate approval,
implementation and review. Normal application flag/configuration is unchanged.

Commands that are available now, from repository root:

```
node scripts/deal-score-pg-validation.mjs --offline
node --test scripts/deal-score-pg-validation.test.mjs
```

Neither command uses the application build, starts a listener, or connects to a
database. TypeScript is transpiled in memory with the existing compiler; no
artifacts, reports, fixture files or build output are written.

## Inspected initialization and imports

- `lib/db/package.json` exports TypeScript source, not a prebuilt JavaScript entry.
- `lib/db/src/index.ts` imports node-postgres/Drizzle and the schema, requires
  ambient DATABASE_URL, and constructs a Pool at import time. This module is
  source-inspected but NEVER imported/evaluated by the offline runner.
- `lib/db/src/schema/index.ts` imports pg-core and constructs table definitions.
  The runner evaluates these definitions without executing DDL or queries.
- `deal-score-query.ts` imports Drizzle, @workspace/db, the flag, qualification,
  and evaluator. Qualification/evaluator share that database dependency.
- `index.ts` imports the application and runs Stripe migrations/backfill before
  listening. `app.ts` imports routes, authentication and webhook integrations.
  Neither file, route registries nor integration/startup helpers are loaded.
- API TypeScript uses ES modules/bundler resolution and workspace references.
  The general build removes/recreates dist and bundles startup/bootstrap/tests.
  The runner does not use that build or existing package test commands.

## Offline isolation

An exact source-import allowlist is parsed with TypeScript before evaluation.
Added static imports/re-exports, dynamic import() and require() are rejected.
Only the reviewed query, flag, evaluator, qualification and schema are evaluated.
The inspected real DB module is replaced by an explicit non-executing adapter:
Drizzle pg-proxy with an always-throwing SQL callback, exposing only query
construction. Transaction/other database access throws before SQL. No node-
postgres driver, connection URL or real database module is needed by this path.

VM evaluation has empty, frozen process-local environment, no application
credentials, no timers or host require, and disabled string/wasm code generation.
Network transports, DNS, listeners, subprocess and worker creation are denied
while the offline assessment runs. Guards are restored afterwards.

The VM and guards are defense in depth for reviewed local source and installed
compiler/Drizzle dependencies, not an adversarial-code security sandbox.

Reports contain import edges, a source-only fingerprint, synthetic boundary
results and safety counters. The fingerprint is NOT a deployed-build attestation.
No SQL parameters, credentials, environment values or raw errors are reported.

## Future configuration gate

Optional `--offline --config <file>` validates only a strict nonsecret shape:

- schemaVersion: 1; environment: non-production; access: read-only.
- authorization: reference and an unexpired expiresAt timestamp.
- endpoint: explicit host/port/database/role, tlsServerName,
  certificateSha256 and allowedAddresses containing IP literals.
- snapshotReference and credentialReference: opaque identifiers, not secrets.
- isolation: operatorConfirmedNonProduction, productionCredentialsExcluded,
  networkRestrictedToApprovedInstance must all be true.

Unknown keys (including inline credentials/URLs), incomplete, expired or
production configurations are rejected. A hostname containing "test" proves
nothing; the shape validator never treats it as evidence. Even accepted claims
are NOT independently verified and never authorize execution. Do not put actual
credentials in this file. Errors do not echo its contents or path.

## Evidence deferred

This stage does not contact or verify any endpoint, resolve DNS, verify TLS,
check database identity/permissions, execute DISTINCT ON in PostgreSQL, measure
plans/latency/pool contention, or establish real-inventory coverage. The actual
SQL builder is compiled, and the evaluator is exercised on synthetic fixtures.

Before any future connected stage: separately approve the isolated instance,
restricted credentials, endpoint/TLS identity, egress enforcement, snapshot rights,
expected database identity and read-only privileges; review the new execution
path; agree workloads/budgets; then authorize each phase explicitly. There is no
automatic advancement from this offline runner to a connected phase.
