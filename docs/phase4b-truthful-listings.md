# Phase 4B — Truthful persisted listing freshness and readability

## Status

Implementation and local verification passed. Production verification remains
pending user-initiated publication of this reviewed build. No Phase 4D work,
feed, MCP, agent integration, geographic enrichment, ingestion change, or
llms.txt was implemented.

## VIN presentation

The persisted mapper now passes `lastSeen`. The renderer displays:

> Last observed in AutoNegotiating's indexed inventory: [UTC observation time].
> Availability should be confirmed with the dealer.

The visible UTC date is enclosed in `<time datetime="[actual ISO timestamp]">`.
For example, the offline observation fixture uses
`datetime="2026-09-30T21:14:00.000Z"`. No `updatedAt` fallback or invented
Schema.org observation property is used. Missing/invalid optional observations
omit the timestamp and retain the indexed-inventory disclosure.

Old availability presentation: unconditional visible “In stock”, Offer
`availability: https://schema.org/InStock`, and a Product Availability property.
New presentation: observed inventory plus dealer confirmation; those unsupported
stock assertions are removed, and Offer availability is truthfully omitted.
Price, currency, condition, seller and canonical identities remain intact.

VIN remains `Vehicle.vehicleIdentificationNumber`, `Product.sku`, and a VIN
additional property. Product MPN is omitted: VIN identification alone is not
standards-based evidence of a manufacturer part number.

## Phase 2 summaries

The existing bounded SELECT projects persisted price, mileage, dealer city and
state in addition to identity and dealer name. Rows render available identity,
positive price, nonnegative mileage (including zero), dealer/location, and the
canonical VIN link. Missing optional facts are omitted; text and links are
escaped. One page-level observation/dealer-confirmation disclosure is used.

Qualification, counts, 100-row pagination, default freshness, Phase 3A mappings,
Phase 3B thresholds, canonicals, sitemaps, schema, ingestion, IndexNow and crawler
directives are unchanged.

## Offline verification

- Existing Node regression suites: 56 passing checks.
- VIN and public read-safety suites: 17 passing checks, including nested cases.
- Python smoke fixtures: 53 passing checks.
- Shared TypeScript references, API and web typechecks: passed.
- API and web production builds: passed.
- Independent source/read-safety review: passed.
- External-network guards recorded zero attempted external requests.
- Public GET/HEAD fixtures recorded zero writes, schedules and upstream calls.
- Fake-transport LIGHT fixture: PASS, 15 simulated requests, 14 checks,
  zero warnings and zero failures.

One new date-display assertion was corrected for Intl punctuation differences;
two smoke fixture assertions were corrected to distinguish GET from HEAD.
Changed tests were rerun successfully; unaffected passing checks remain valid.

Development verification checked a real Phase 2 page and a qualifying VIN.
The production target VIN is absent from development; its unavailable page is
expected and its successful SSR is covered by offline persisted fixtures.

## Production LIGHT mode

After publishing this reviewed build:

```sh
pnpm smoke:production
# Equivalent explicit selection:
pnpm smoke:production --light
```

LIGHT is the default, with a hard 15-request cap. It checks health attestation,
five VIN diagnostics, the sitemap index, static/first VIN sitemaps, homepage
and directory, one Phase 2 family, one Phase 3A entity, one Phase 3B year, and
one pagination probe. VIN diagnostics are reserved before discovery. Complete
advertised hierarchy data is retained for comparison despite sampled fetches.
Counts and coverage are explicitly labeled partial. SEO redirects are reported
without following them.

Both modes require independent local-source approval and an exact matching
live health stamp before any SEO/VIN requests. The approved Phase 4B source
fingerprint is:

`0afc21948237d184a5c8a4949ac97ad176e803deae119fc58db11aa2de53bff8`

FULL is retained only as an explicitly invoked option:
`pnpm smoke:production --full`. It was not run against production in Phase 4B.

Actual production LIGHT requests this implementation turn: **0**.
Production LIGHT outcome: **NOT RUN — awaiting publication**, not PASS or FAIL.
Auto.dev API calls from implementation/testing: **0**.
No IndexNow submission or bootstrap was performed.

## Files changed

- `artifacts/api-server/src/lib/vehicle-page.ts`
- `artifacts/api-server/src/lib/persisted-vehicle-page.ts`
- `artifacts/api-server/src/lib/inventory-index.ts`
- `artifacts/api-server/src/routes/seo.ts`
- `artifacts/api-server/src/persisted-vehicle-page.test.ts`
- `artifacts/api-server/src/seo-read-safety.test.ts`
- `scripts/production_seo_smoke.py`
- `scripts/test_production_seo_smoke.py`
- This report.
- Project quota-boundary memory notes.

## Warnings and review boundary

Existing bundle-size warnings remain. The development homepage logs also contain
an existing `initClerk` initialization error, outside the changed SSR routes;
authentication code was not changed.

Stop for review and publication/production LIGHT verification before Phase 4D.