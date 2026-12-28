# Deal Score: non-production prerequisites

## Current authorization and readiness

This document prepares prerequisites only. It does not authorize provisioning,
credential creation, snapshot extraction/restoration, database connections,
queries, connected-runner implementation, or any validation phase.

No approved instance, identity, restricted credential reference, endpoint/TLS
evidence, snapshot or egress policy has been supplied for this stage. Every gate
below is therefore OPEN, not established by the repository or a hostname.
Existing application settings and DEAL_SCORE_ENABLED remain unchanged.

## Operator evidence worksheet

Provide nonsecret evidence references and configuration facts, not passwords,
connection strings, tokens, private keys or copied environment files.

| Gate | Required evidence | Status |
|---|---|---|
| Scope | Approval reference, expiry, exact permitted phase and resource/request budget | OPEN |
| Instance | Operator-confirmed dedicated non-production instance, owner and provider resource reference | OPEN |
| Endpoint | Explicit hostname/port, expected IP addresses and expected database name | OPEN |
| TLS | Verified server name, trusted certificate chain and SHA-256 certificate fingerprint; certificate-rotation procedure | OPEN |
| Network | Evidence runner egress can reach only the approved instance; production and other external destinations excluded | OPEN |
| Credentials | Dedicated non-production role and opaque protected-secret reference; confirmation production credentials are absent/unusable | OPEN |
| Permissions | Expected role, CONNECT/schema access and SELECT on approved inventory; no write, DDL, migration, administrative or replication privileges | OPEN |
| Data | Snapshot reference, permitted use, provenance/extraction date, sanitization, retention and disposal rules | OPEN |
| Correctness | Approved, already-prepared case-variant and 4/5/500/501-distinct cohorts, with independently specified expected representatives/results | OPEN |
| Performance | Snapshot representativeness, table size/distributions, PostgreSQL version/collation, existing indexes/statistics and hardware | OPEN |
| Workload | Agreed samples, concurrency, duration, cancellation/stop conditions and latency/search-regression budgets | OPEN |
| Execution path | Separately reviewed connected runner with destination, TLS, identity, read-only and no-fallback enforcement | OPEN |

Do not obtain production evidence by querying production. An operator must supply
approved records or an existing appropriately authorized snapshot. If no suitable
instance/dataset exists, proposing how to create it is a separate step; do not
provision, export, restore or seed it under this checklist.

## Nonsecret configuration template

`docs/examples/deal-score-nonproduction-config.json` mirrors the current offline
runner's required keys. It intentionally fails validation: approval expiry and
endpoint details are absent, address list is empty and isolation claims are false.
Do not turn claims true without evidence. Keep actual credentials outside the
repository; credentialReference is an opaque identifier, not a secret value.

An operator-approved completed copy must contain:

- schemaVersion 1, environment non-production, access read-only.
- authorization.reference: an opaque approval identifier; expiresAt: an explicit
  future timestamp with timezone. Document narrower phase limits in the approval.
- endpoint.host/port/database/role: exact approved destination and identity.
  The current validator accepts DNS hostnames, not an IP literal in host.
- endpoint.tlsServerName/certificateSha256: expected TLS identity and 64 hex-digit
  SHA-256 fingerprint. No certificate retrieval occurs in this preparation stage.
- endpoint.allowedAddresses: approved IP literals from operator evidence; no DNS
  lookup is performed here.
- snapshotReference/credentialReference: opaque identifiers. Current identifier
  fields accept only letters, digits, underscore and hyphen, up to 128 characters.
- isolation: all three claims supported by operator evidence.

These fields are configuration claims, not independently verified isolation.
Passing the offline shape check does not authorize a connection, establish TLS
trust, verify permissions, or establish that the destination is non-production.
A hostname containing "test" is never sufficient proof.

## Approval sequence

1. Establish whether a suitable isolated instance and prepared dataset already
   exist; record nonsecret evidence using this worksheet.
2. Resolve ownership, data rights, restricted credentials and egress prerequisites
   through separately approved operator actions, if necessary.
3. Complete a nonsecret configuration copy. The checked-in example remains
   unapproved; do not insert credentials into it or application DATABASE_URL.
4. Separately approve any offline configuration-shape check. The only existing
   CLI mode is --offline; supplying --config never enables connected execution.
5. Separately approve implementation/review of identity-only validation.
6. Only after that review, separately authorize the first bounded non-production
   connection and identity check. Correctness, performance and search-impact
   phases each remain separate approvals.

No commands in steps 4–6 have been run as part of preparing these prerequisites.
The existing API must not be restarted to enable validation or change scoring:
its startup Stripe migration/backfill side effects remain unresolved.
