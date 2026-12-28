# Phase 4D2 — inventory data audit

## Evidence and scope

This is a repository-only audit, not a verification of current upstream or
production data. No Auto.dev call, production request, database query, inventory
refresh/backfill/seeding, migration, IndexNow/bootstrap, or smoke run was made.
Application code and the Phase 4D1 implementation are unchanged.

Labels used throughout:

- **Fact (F):** directly established by cited code, types, or existing fixtures.
- **Inference (I):** a consequence of that implementation, not measured live.
- **Unverified (U):** requires a provider contract, captured upstream sample,
  population measurement, rights confirmation, or separately authorized review.
- **Recommendation (R):** a future design proposal, not implemented or approved
  by this report. Its citations identify the present constraint it addresses.

References at the end provide repository paths and line numbers. “Read by code”
means the application recognizes a key; it does **not** prove Auto.dev currently
returns that key, its declared type, or its population rate.

## 1. Executive summary

1. **F:** There are two inventory intake paths: unsorted legacy `/api/listings`
   responses and sorted v2 `/listings` responses. Both ultimately feed the same
   active-inventory normalizer/upsert. Transport returns `unknown`; downstream
   casts use open records rather than a validated upstream schema. Therefore a
   complete, current provider response shape cannot be established here.
   [^transport][^legacy][^v2][^normalizer]
2. **F:** The v2 mapper reads `location[0]` as longitude and `location[1]` as
   latitude, plus a primary image and several specifications. **U:** coordinate
   meaning/order/datum/accuracy, image longevity, and current population are not
   validated by that mapper or an original upstream fixture. None of those
   enrichment fields is stored in modeled `active_inventory`. [^v2][^db]
3. **F:** Public VIN SSR, Phase 2/3A/3B directories, and persisted search use the
   persisted inventory path. The canonical inventory model contains dealer
   name/city/state and source URL, but no street address, ZIP, coordinates,
   verified dealer identifier, dealer-website field, or image field.
   **I:** present canonical persistence is not radius- or image-feed-ready.
   [^db][^ssr][^phase2][^phase3a][^phase3b][^search]
4. **F:** Images may survive in user-specific favorites/search-image JSON; that
   is not an authoritative public inventory image store. **U:** no image/data
   redistribution entitlement is established by the reviewed evidence.
   Receiving or already displaying a URL does not establish permission to
   publish it in SSR, structured data, a feed, or a cached image service.
   [^saved][^favorite][^ui]
5. **R:** Start with source/provenance/rights confirmation, then separately review
   minimal optional persistence and ingestion changes. Capture approved fields
   only from already-successful ordinary inventory responses, never a paid
   search fallback, VIN enrichment sweep, or backfill initiated by reads.
   Preserve observation freshness, taxonomy, and VIN pagination.
   [^legacy][^v2][^lifecycle][^qualification][^cursor]

## 2. Existing ingestion and persistence architecture

### 2.1 Transport and response handling

**F:** `autodevGet` requests `https://auto.dev/api/...`; `autodevV2Get` requests
`https://api.auto.dev/...`. HTTP errors throw; success returns `body.json()` as
`Promise<unknown>`. There is no provider-schema validation in these functions.
This audit read their implementation without importing or invoking them.
[^transport]

**F:** `/api/inventory` requires a shopper ZIP. For nondefault sorting, it calls
v2 `/listings`, reads `data`, maps nested `vehicle`/`retailListing` and an array
`location` into legacy-like records, then schedules price snapshots and active
inventory indexing. No v2 inventory response cache is used in this branch.
Its ZIP/distance request is an existing upstream shopper search, **not** evidence
that the persisted search supports geography. [^v2]

**F:** The default path accepts `records`, `listings`, or `data` envelopes and
returns the original response. Its cache fetch callback indexes only fresh,
successful nonempty upstream results. An empty result has an existing retry
path; no such retry exists in persisted search. Cache hits bypass indexing,
although the route can still record price snapshots from cached results.
Inventory cache TTL is five minutes. [^legacy][^cache][^prices][^search]

### 2.2 Normalization, validation, and writes

**F:** The normalizer accepts flat keys plus nested `vehicle`/`retailListing`
fallbacks. VIN is trimmed/uppercased and pattern-checked; missing make/model
reject the row. Optional text is trimmed and string-coerced; numbers are rounded
after finite-number or permissive string parsing. This is not full semantic
validation of dealer identity, price currency, image rights, or coordinates.
[^normalizer][^coercion][^qualification]

**F:** Only the returned inventory fields are inserted. Duplicate VINs within a
response collapse to the last value for that VIN. Async indexing is
fire-and-forget with logged failures: an HTTP success does not prove the DB
upsert subsequently succeeded. Upsert overwrites optional facts, updates
`lastSeen`/`updatedAt`, sets `active=true`, and preserves existing `firstSeen`.
Missing optional fields can overwrite previous values with null.
[^normalizer][^upsert]

**F:** Indexing runs opportunistic stale maintenance, with a 15-minute local
maintenance interval. It deactivates old rows and changes `updatedAt`, not
`lastSeen`. New/material/reactivated observations and stale transitions can
queue IndexNow through the existing ingestion lifecycle; merely auditing these
functions does not execute them. [^changes][^notifications][^lifecycle]

### 2.3 Persisted readers

| Reader | Current data flow and conclusion |
|---|---|
| Public `/vehicle/:vin` | **F:** qualified persisted lookup → restricted listing adapter → HTML/JSON-LD renderer. No live inventory fallback. Adapter does not pass image/specification/ZIP/coordinate fields. [^ssr] |
| Phase 2 `/cars` and make/model pages | **F:** qualified persisted groups/pages; page projection contains identity, price/mileage, dealer name/city/state. No coordinates/images in that projection. [^phase2] |
| Phase 3A shopper entities | **F:** one approved BMW registry, exact make/model/trim predicates plus shared qualification; persisted rows ordered by VIN. Directory indexability requires two observations. [^phase3a] |
| Phase 3B year/entity pages | **F:** reuse Phase 3A entity predicate plus exact year, persisted rows ordered by VIN; indexability requires three observations. [^phase3b] |
| Phase 4D1 `/api/search/vehicles` | **F:** explicit persisted projection, read-only transaction, 2-second statement timeout, VIN keyset, `limit+1`. It returns observation/coverage metadata and does not confirm dealer availability. Geography is explicitly rejected. [^search][^search-query] |

**F:** Shared qualification is active status, configured observation-age cutoff,
VIN pattern, and nonblank make/model. Default freshness is 30 days (configurable
within existing bounds); the actual deployed configuration was not queried.
Read cutoffs compute age without maintenance writes. **R:** do not change these
rules or replace observation time with enrichment/local modification time.
[^qualification][^lifecycle]

## 3. Field-by-field source-to-database matrix

### Interpretation

All provider population rates and current raw response types are **U**. No
original captured inventory response was found in the reviewed material.
There is an existing test fixture documented as a production persisted-row
snapshot, and separate synthetic fixtures. Neither establishes an exhaustive
Auto.dev response schema or coordinate/image coverage. [^samples]

“Persisted” below refers to modeled canonical `active_inventory`, not arbitrary
user JSON. All its optional factual columns are nullable. Required identity
validation describes accepted rows, not completeness of every upstream result.
[^db][^normalizer]

### 3.1 Dealer, location, and source fields

| Field | Source-shape evidence / current read | Canonical persistence | Population, provenance, radius suitability |
|---|---|---|---|
| Dealer street address | **U:** no street-address key read in audited inventory mapping/normalizer. | **F:** no modeled column. | Unknown availability and precision; not usable today. [^v2][^normalizer][^db] |
| Dealer city | **F:** v2 `retailListing.city`; flat `city`/`dealerCity` or nested retail fallback read by normalizer. | `dealerCity`, nullable. | Optional; one stored snapshot has a city. No geocoding/provenance validation; city is not a radius origin/point. [^v2][^normalizer][^db][^samples] |
| Dealer state | **F:** v2 `retailListing.state`; flat `state`/`dealerState` or nested fallback. | `dealerState`, nullable. | Optional; no state normalization/coordinate precision guarantee. Never a radius substitute. [^v2][^normalizer][^db] |
| Dealer ZIP/postal code | **U:** no consumed dealer-ZIP key established. Request `zip` and saved-search `zip` are shopper criteria, not dealer ZIP. | No dealer-ZIP column. | Unknown; cannot use the shopper's search ZIP as a listing's ZIP. [^v2][^legacy][^saved][^db] |
| Longitude | **F:** v2 array `row.location[0]` mapped to `lon`; no scalar/type/range validation beyond `Array.isArray`. | Discarded by canonical normalizer. | **U:** tuple order, coordinate reference system, physical location represented, accuracy and completeness. Not presently radius-ready. [^v2][^normalizer][^db] |
| Latitude | **F:** v2 `row.location[1]` mapped to `lat`; same limitations. | Discarded. | **U:** same provenance/accuracy gaps; legacy coordinate fields are not established. [^v2][^normalizer][^db] |
| Stable dealer/location identifier | **F:** client recognizes flat `providerGroupId`. V2 mapper does not carry it into normalized records; its meaning as a stable dealer or branch ID is **U**. | No identifier/source-namespace columns. | Do not treat a provider grouping ID, dealer name, or guessed domain as verified identity. [^ui][^v2][^db] |
| Dealer name | **F:** v2 `retailListing.dealer`; flat `dealerName`/`dealer`, nested fallback. | `dealerName`, nullable. | Optional/string-coerced; not uniqueness, legal merchant identity or branch verification. [^v2][^normalizer][^db] |
| Dealer website | **F:** generic SSR renderer recognizes `dealerWebsite`; canonical adapter does not supply it, nor does inventory normalizer capture that key. | No dedicated website column. | Actual upstream website availability/ownership **U**. A dealer URL alias can instead populate generic `sourceUrl`; that does not verify website ownership. [^renderer][^ssr][^normalizer][^db] |
| Source/listing URL | **F:** v2 `retailListing.vdp`; normalizer tries `sourceUrl`, `clickoffUrl`, `dealerListingUrl`, `dealerUrl`, `listingUrl`, `vdpUrl`, then nested VDP. | `sourceUrl`, nullable; relative paths made absolute on Auto.dev. | Optional. It may be an Auto.dev VDP rather than dealer-origin listing. No stored URL-kind/provenance marker. Search checks HTTP(S)/no credentials; it does not verify a dealer. [^normalizer][^coercion][^renderer][^source-url] |
| Distance from original live query | **F:** frontend recognizes `distanceFromOrigin` and divides by 1609 for display. V2 mapper does not forward this key. | Not persisted. | **U:** source units and completeness. Query-relative distance is not a reusable dealer coordinate or distance from a new persisted-search origin. [^ui][^v2][^db] |

### 3.2 Images

| Field | Source-shape evidence / current read | Canonical persistence / handling | Confidence |
|---|---|---|---|
| Primary image | **F:** v2 `retailListing.primaryImage` → `primaryPhotoUrl`; frontend also recognizes legacy `primaryPhotoUrl`. | No image column; canonical normalizer omits it. | Current raw population, MIME/content, stability/expiry and rights **U**. [^v2][^ui][^normalizer][^db] |
| Image/gallery array | **F:** v2 synthesizes `photoUrls` from one primary image, not a demonstrated full provider gallery. Client recognizes legacy `photoUrls`. | User favorites may save transformed `allPhotos`; no authoritative inventory gallery. | Full v2 gallery existence **U**; do not invent a provider gallery key. [^v2][^ui][^favorite] |
| Attribution, owner, license, expiry, observation metadata | **U:** no such keys established by the consumed image mapping. | No modeled inventory image-rights/provenance fields. | Public/feed reuse must await independent rights and longevity confirmation. [^v2][^db] |

### 3.3 Vehicle and price fields

| Field | Source-shape evidence / current read | Canonical persistence and loss | Population/semantics |
|---|---|---|---|
| VIN | **F:** v2 `row.vin`; normalizer `vin`/`VIN`/nested `vehicle.vin`. | Uppercase VIN primary key, pattern-checked. | Required for accepted inventory; not verification of seller stock or ownership. [^v2][^normalizer][^db] |
| Year/make/model/trim | **F:** v2 nested `vehicle` keys; flat and nested normalizer fallbacks. | Stored; make/model required at normalization, year/trim nullable. | Source values optional before validation; year numeric rounding is not full model-year validation. [^v2][^normalizer][^coercion][^db] |
| Exterior color | **F:** v2 `vehicle.exteriorColor` → `displayColor`; client reads `displayColor`/`color`. | Discarded by canonical ingestion. | Optional/unverified population and value vocabulary. [^v2][^ui][^normalizer] |
| Interior color | **U:** no consumed inventory key established. | No column. | Do not assume provider support or invent a key. [^v2][^normalizer][^db] |
| Drivetrain | **F:** v2 `vehicle.drivetrain`; client `drivetrain`. | Discarded. | Optional; scalar/object/vocabulary contract unverified. [^v2][^ui][^normalizer] |
| Engine | **F:** v2 `vehicle.engine`; client `engine`. | Discarded. | Optional; preserve a validated descriptive value rather than assume structured displacement/cylinders exist. [^v2][^ui][^normalizer] |
| Transmission | **F:** v2 `vehicle.transmission`; client `transmission`. | Discarded. | Optional and not schema-validated. [^v2][^ui][^normalizer] |
| Fuel type | **F:** v2 `vehicle.fuel` → `fuelType`; client `fuelType`. | Discarded. | Optional; no verified normalized fuel vocabulary. [^v2][^ui][^normalizer] |
| Body style | **F:** v2 `vehicle.bodyStyle`; client `bodyStyle`/`bodyType`. | Discarded. | Optional; currently usable only as received live UI data. [^v2][^ui][^normalizer] |
| Description / VIN-specific features | **U:** no description/features key consumed by audited inventory mapper/normalizer. The separate feature endpoint generates generic suggestions with Gemini. | No inventory columns. | Generated suggestions are not observed equipment for a specific VIN. Separate VIN APIs call Auto.dev and must not be invoked for this audit/enrichment sweep. [^v2][^normalizer][^features][^vin-api] |
| Price | **F:** v2 `retailListing.price`; normalizer `priceUnformatted`/`price`, nested fallback. | Rounded integer `price`; price snapshots also round positive amounts. | Original sub-dollar precision lost. Explicit search price constraints exclude unknown/nonpositive prices. [^v2][^coercion][^normalizer][^prices][^search] |
| Currency / fees | **F:** renderer assumes USD; client recognizes legacy `pricePlusFees`/`recentPriceDrop`. V2 mapper does not forward those metadata keys. | No currency/fee-metadata columns. | Actual upstream currency key/units and fee completeness **U**. USD rendering is not proof of provider currency provenance. [^renderer][^ui][^v2][^db] |
| Mileage | **F:** v2 `retailListing.miles`; flat `mileageUnformatted`/`mileage`/`miles` fallbacks. | Rounded integer; no unit column. | UI/SSR assume miles. Search preserves zero; source-unit consistency is not validated. [^v2][^normalizer][^renderer][^search] |
| Condition | **F:** v2 maps truthy `retailListing.used` to used, everything else to new. Direct nested normalizer fallback distinguishes strict true/false/unknown. | Nullable text `condition`. | V2 missing `used` can become “new”; malformed truthy values can become “used”. Current raw contract/mandatory status **U**. [^v2][^normalizer] |
| Availability / active | **F:** ingestion sets `active=true`; stale lifecycle can deactivate. No provider availability field is consumed here. | Internal active/observation state, not confirmed dealer stock. | Search explicitly returns `dealerAvailabilityConfirmed=false`; do not derive guaranteed in-stock/sold status. [^normalizer][^lifecycle][^search] |
| Creation/history/report metadata | **F:** v2 maps `row.createdAt`, `row.history`, `retailListing.carfaxUrl`; UI recognizes them and also constructs a CARFAX URL from VIN. | Not canonical inventory fields. | Creation semantics, history rights, and report access **U**; cannot substitute for `lastSeen` or a verified history entitlement. [^v2][^ui][^db] |

## 4. Geographic data readiness

**Conclusion (I): not ready for trustworthy persisted ZIP/radius filtering.**
The code offers a possible v2 coordinate intake opportunity, not persisted,
validated dealer coordinates. Dealer name/city/state do not resolve these gaps.
There is no ZIP-coordinate reference in the modeled inventory schema or the
persisted query implementation. No physical database schema was inspected.
[^v2][^db][^search][^search-query]

**Required confirmation (U/R):**

- Obtain a redacted original legacy/v2 sample and provider definitions through
  already-authorized ordinary traffic or supplied documentation, without an
  audit-triggered API request. Establish whether `location` is dealer premises,
  vehicle location, a city centroid, or another approximation. Confirm tuple
  order, datum, finite numeric types, ranges and accuracy. [^v2][^transport]
- Establish usable dealer/location identity. A dealer group may contain multiple
  branches; coordinate reuse must be tied to the actual location and provider
  namespace, not name or the frontend's guessed dealer domain. [^ui][^db]
- Choose a separately approved, licensed ZIP-to-coordinate reference and record
  dataset/version, coverage and update policy. Do not assume public availability
  implies unrestricted redistribution. Distinguish postal ZIP centroids from
  approximations such as census-area centroids; document the selected meaning.
  No such source/license was verified in this audit. [^db][^search-query]
- If dealer geocoding is needed, reliable address data, service/data licensing,
  quality thresholds, cost approval and asynchronous ingestion-side processing
  are prerequisites. Never geocode on a persisted search miss. [^db][^search]

## 5. Image persistence and rights assessment

### Technical handling

**F:** The v2 route preserves the original primary image URL and creates a
single-element gallery. The client keeps `img` as received but removes everything
after `?` from gallery `allPhotos` URLs. **I:** this may remove authentication,
expiry, rendition or other required parameters; it is not a stability guarantee.
**U:** there is no inspected actual image URL proving whether that currently
occurs. Do not fetch URLs to investigate in this phase. [^v2][^ui]

**F:** Favorites store client-submitted listing JSON, including the transformed
car object; saved-search images can also be stored in JSON. These are
user-specific snapshots with no inventory freshness/license authority. Do not
mine them for a public inventory feed or use them as a rights-cleared fallback.
[^saved][^favorite]

**F:** The generic SSR renderer accepts absolute image URLs and emits images in
HTML, Vehicle and Product JSON-LD. The actual persisted adapter supplies none,
so current public persisted VIN pages have no inventory photo. Existing tests
assert missing images remain absent. Adding a DB image column alone would not
connect that image to SSR: adapter/projection changes would also be necessary,
subject to later approval. [^ssr][^renderer][^image-test][^search]

### Rights and safe exposure

**U:** No provider/dealer image license, attribution requirement, hotlink/cache
entitlement, retention period, derivative/resizing permission, feed-distribution
permission, or revocation obligation was established by the reviewed code and
documentation. Present UI usage is not an independent grant of rights.
The implementation contains URL consumers, not evidence of contractual rights.
[^v2][^ui][^renderer]

**R:** Before public reuse, obtain permission for the intended surfaces separately:
browser display, SSR/structured data, and third-party feed redistribution.
Validate required attribution, authorized hosts, original URL handling, expiry,
storage/retention and takedown obligations. Do not cache/rehost/download an image
simply to make a temporary URL permanent. Unknown/restricted rights should mean
no public image; expiration should mean omit/unavailable, not a paid refresh
from the read path. Future proxying would need separately reviewed SSRF/resource
protection. No image proxy exists in the audited persisted path. [^ssr][^search]

## 6. Recommended minimum schema/ingestion changes — future approval only

The modeled inventory contract lacks the following fields. **R:** any adoption
needs a separately reviewed migration and typed normalization/ingestion change;
no migration is performed or assumed safe by this report. Avoid storing an
unbounded raw payload as a substitute for a reviewed field contract. [^db][^normalizer]

| Candidate group | Minimum proposed persistence | Capture without additional upstream requests? | Missing/change policy and effects |
|---|---|---|---|
| Geographic point | Nullable validated latitude/longitude pair; location source, precision/quality and coordinate observation time. | **I:** possible on existing successful v2 inventory responses if provider tuple semantics are confirmed; legacy support unverified. | Preserve only when the same verified dealer/location remains and the previous point meets a separately approved age policy. Otherwise invalidate/exclude from geo filtering; never infer from city/state. [^v2][^db] |
| Dealer/location identity | Provider-scoped dealer/location ID when verified; optional street address, ZIP and website only when actually supplied/approved. | V2 ID/address/ZIP availability **U**; do not add lookups merely to fill these fields. | Invalidate retained coordinates/address/website if identity changes; name equality is insufficient. No fabricated dealer domain. [^v2][^ui][^db] |
| Primary image | Start with an optional primary URL plus source/observation/expiry-if-known and rights/attribution metadata; defer galleries. | **I:** v2 primary is a known code intake point, but license and raw type must be confirmed first. | Omitted image: retain only within permitted rights/retention/expiry and compatible listing identity; otherwise omit/clear. Revocation explicitly disables exposure. Preserve required URL query parameters. [^v2][^ui][^db] |
| Optional specifications | Nullable validated exterior color, body style, fuel, drivetrain, engine and transmission, with field provenance/age. | **I:** v2 mapper already reads these; no extra call needed if present in an ordinary successful response. Interior/features remain unsupported until proven. | Missing does not fabricate an empty factual value; preserve only with clear provenance/age. Ignore malformed enrichment rather than changing base inventory qualification. [^v2][^normalizer][^qualification] |
| Price/units metadata | Verified currency/price basis/mileage unit only after contract confirmation; decimal price storage only if separately justified. | Actual currency/fee keys **U**. Existing mapper already captures numeric price/miles. | Do not infer fees, currency or conversion from formatting. Precision changes require separate compatibility review; no silent conversion in this phase. [^coercion][^db][^renderer] |

### Lifecycle policy

**F:** Today optional canonical fields are overwritten from the latest accepted
observation; material notifications compare identity/condition/price/mileage/
dealer/source fields, excluding clocks. `updatedAt` advances on every upsert,
including unchanged values, while notification decisions are separate.
[^changes][^upsert]

**R:** For each new optional field define three distinct outcomes: omitted
(potentially retain), explicitly unavailable/revoked (clear/disable), and invalid
(reject enrichment/mark its quality, not invent a value). Without a provider
contract distinguishing omission from deletion, choose a conservative documented
policy. Retained enrichment needs its own observation time; a new VIN observation
does not prove an omitted old coordinate/image was freshly re-observed.
[^normalizer][^upsert]

**R:** A successful inventory observation continues to advance `lastSeen`
according to the existing ingestion semantics. Local enrichment, ZIP-reference
updates, rights review, rendering and indexing must **never** advance it.
Local changes may advance `updatedAt` without reactivating inventory.
`firstSeen` and the 30-day default remain unchanged. [^db][^upsert][^lifecycle]

**R:** Extend material-change notification policy only for approved public
representation changes. An image addition/removal may warrant VIN notification;
coordinates used only for API filtering need not notify every directory. Avoid
notification churn for provenance clocks alone, and keep required notifications
in the write lifecycle, never in public reads. Directory eligibility/taxonomy
must not change merely because enrichment is present or absent.
[^changes][^notifications][^phase3a][^phase3b]

**Read safety (F/R):** Existing fixtures assert public reads perform no writes,
upstream requests or IndexNow scheduling; persisted search also guards timers
and freshness mutation. Future enrichment must retain these boundaries. The
audit inspected assertions; it did not rerun application tests or execute
ingestion/maintenance. [^read-tests][^search-tests]

## 7. ZIP/radius feasibility and limitations

**R:** Persisted-only geography is technically feasible after the preceding data
and licensing gates, but not by extending today's city/state predicate.
The current endpoint intentionally rejects geography. [^search-query][^search]

Future design requirements:

1. **Origin and distance meaning:** validate ZIP as text (preserve leading
   zeros), country/coverage and bounded radius. Resolve from an approved local
   reference; disclose centroid approximation. Specify straight-line distance,
   units, Earth/datum model and boundary behavior—not driving distance.
   No caller-time network geocoding. [^search-query][^search]
2. **Coordinates:** validate finite numeric pairs, ranges, axis order and quality.
   Do not treat an individually zero latitude/longitude as automatically missing.
   Missing, invalid, obsolete or insufficiently precise points fail an explicit
   radius constraint, but must not remove otherwise-qualified nongeographic
   inventory. Distances cannot be inferred from city/state. [^db][^qualification]
3. **SQL and correctness:** apply geographic filtering before VIN ordering and
   `limit+1`. An approved great-circle SQL calculation or supported geospatial
   approach is a future option, not existing code. If using a bounding-box
   prefilter, handle dateline/polar cases and still perform the final distance
   test; filtering a fetched page in application code can break completeness.
   [^search]
4. **Pagination:** retain VIN ascending/keyset, not distance sorting. Include
   normalized origin/radius/units and any required reference-version scope in
   the cursor's filter hash, preserving 15-minute expiration and limit binding.
   Existing pages are not frozen snapshots; moving listings may enter/leave a
   radius between pages. Do not promise snapshot consistency. [^cursor][^search]
5. **Performance:** there is currently a VIN PK, active/last-seen and raw
   make/model indexes—not a modeled geographic index. Obtain a separately
   authorized representative query-plan/performance review before proposing
   any index, extension or migration. Retain page/query/rate/concurrency bounds;
   do not claim a distance calculation will meet the current 2-second statement
   timeout without measurement. No EXPLAIN or DB query was run here.
   [^db][^search][^search-limits]
6. **Coverage disclosure:** return reference/coordinate provenance, approximation
   and observation age, and state that missing/low-quality coordinates are
   excluded from geographically constrained results. Any aggregate coverage
   metrics should come from separately authorized bounded analysis, not guessed
   population rates or an unrestricted COUNT added to each request.
   Persisted observations remain incomplete and availability unconfirmed.
   [^search]

## 8. Product-feed / AI-discovery readiness

| Dimension | Assessment |
|---|---|
| Technical identity and facts | **F/I:** canonical VIN identity, factual price/mileage/condition/dealer text, source URL, observation time and qualification are a useful starting point. Current projections have no public image, geographic point, verified seller ID or currency field. A feed is not implemented by this audit. [^db][^search] |
| Price and availability correctness | **U:** currency/fee/source-unit contracts need confirmation. Internal active state is not guaranteed in-stock dealer inventory; missing values cannot become invented defaults. A future feed needs explicit stale/removal/refresh handling without extending inventory freshness. [^renderer][^lifecycle][^search] |
| Image/data usage rights | **U:** API receipt and present browser display do not establish public redistribution, caching or third-party feed rights. Dealer/source/vehicle data rights must also be checked for the intended delivery channel. [^transport][^ui] |
| Seller/merchant identity | **F/U:** stored dealer name and SSR `AutoDealer` markup do not establish legal merchant identity, ownership of a website, consent, inventory control or ability to fulfill a transaction. Frontend `guessEmail`/derived domain must not supply merchant verification. Verify whether the site is a merchant, aggregator or authorized dealer representative. [^db][^renderer][^ui] |
| Marketplace eligibility / approval | **U:** no reviewed repository evidence grants OpenAI or other marketplace enrollment, vehicle-category eligibility, dealer representation rights or acceptance of the selected feed transport. Those are separate external confirmations, not consequences of JSON-LD or API availability. [^renderer][^search] |
| Feed schema / transport | **R:** after explicit approval, confirm the then-current supported schema for the intended file/API transport and validate it separately. Do not invent required fields or combine remembered/draft schemas; persist only provider-supported, rights-cleared facts. Existing search JSON is not a validated marketplace feed. [^search][^db] |
| Search discovery / ranking | **U:** this audit establishes no ChatGPT Search ranking outcome. An endpoint, llms.txt, MCP or another integration is not evidence of partner approval, ingestion, placement or ranking improvement. No such integration is built here. [^search] |

## 9. Risks, unknowns and confirmation decisions

| Priority | Risk / required decision |
|---|---|
| Blocking | Current upstream schema and geographic/image population are not established by original captured responses or authoritative provider definitions. Approve evidence collection from existing successful traffic, not extra API requests. [^transport][^samples] |
| Blocking | Coordinate physical meaning/precision and ZIP-reference licensing unresolved; city/state is insufficient. Select acceptable accuracy and missing/stale-coordinate policy before geographic implementation. [^v2][^db] |
| Blocking | Image/data public and feed reuse rights unresolved. Confirm attribution, expiration, caching, redistribution and revocation before persisting/exposing images for those purposes. [^v2][^ui] |
| High | Legacy/v2 parity: optional fields may be cleared; v2 missing `used` becomes “new”; number/string coercion and rounding can lose meaning. Any correction needs separate normalization/contract review, not an unannounced audit fix. [^v2][^coercion][^upsert] |
| High | Image query-string removal may invalidate temporary/signed URLs. Do not treat transformed favorite JSON as canonical source data. [^ui][^favorite] |
| High | VIN is one-row identity; duplicate/source observations overwrite each other. Multiple dealer listings for one VIN and dealer movement require an explicit identity/ownership policy before coordinate reuse or seller-specific feeds. [^db][^upsert] |
| High | USD/US/miles formatting assumptions and guessed contact/domain information are not verified currency, location or merchant provenance. [^renderer][^ui] |
| High | Last-seen ingestion is asynchronous; HTTP success is not proof of persistence. Measure capture/population through a separately authorized method before claiming comprehensive geo/image coverage. [^upsert] |
| Review gate | Geo index/extension/performance suitability has not been measured. No index should be added before a reviewed query-plan justification. [^db][^search] |

## 10. Phased recommendation and dependencies

These are recommendations, **not project tasks or permission to implement**.

1. **Evidence and rights gate:** obtain provider definitions/redacted actual
   samples from existing approved traffic, and written image/data usage terms.
   Establish dealer/location identity, coordinate meaning, field units/types,
   omissions/deletions, image expiry and redistribution permissions.
   **Depends on:** explicit authorization and provider/dealer confirmation.
   [^transport][^v2][^ui]
2. **Minimal persistence/ingestion design:** select only proven nullable fields;
   specify provenance/field observation clocks, clearing/invalidation, branch
   parity, dealer movement and approved notification behavior. Review migration
   separately, then capture only on existing successful inventory ingestion.
   **Depends on:** phase 1; no search/VIN-triggered enrichment calls.
   [^db][^normalizer][^upsert][^notifications]
3. **Geographic feasibility review:** choose licensed/versioned ZIP reference,
   distance/accuracy policy, missing-coordinate disclosure and bounded SQL
   design. Evaluate representative plans before proposing indexes/extensions.
   **Depends on:** verified coordinates, reference rights and explicit analysis
   authorization. [^db][^search]
4. **Separately approved geographic implementation:** only after the prior gates,
   add validated persisted predicates and cursor scope while retaining VIN
   order, expiration, qualification and zero-upstream read safety. Add offline
   boundary/missing/invalid/movement/pagination/branch-parity fixtures; publishing
   and production validation remain independently authorized steps.
   **Depends on:** phases 1–3 plus implementation review. [^cursor][^read-tests][^search-tests]
5. **Independent image/feed decision:** connect rights-cleared image persistence
   to projections/SSR only if approved; consider a feed only after merchant/
   marketplace/schema eligibility is independently confirmed.
   **Depends on:** image longevity/rights, seller identity, stale/removal policy
   and separate integration approval. Geography is not automatically a feed
   prerequisite, and feed approval does not authorize geography.
   [^ssr][^renderer][^search]

## Safety and delivery

Only this report and a standing image/feed-rights memory note were authored.
No application code, schema/index, endpoint, qualification, taxonomy, freshness,
search implementation or cursor behavior was changed. Existing tests were
inspected, not executed; no server was restarted or app page opened.

Audit-attributable Auto.dev calls: **0**. Production HTTP requests: **0**.
Database queries/writes: **0/0**. Inventory refresh/backfill/seeding:
**0**. IndexNow submissions/bootstrap: **0**. Production smoke runs: **0**.

Stop at this report. Every implementation, migration, query-plan exercise,
data collection, publication and production validation requires its own approval.

## Repository evidence

[^transport]: `artifacts/api-server/src/lib/autodev.ts:3–5,36–85` — origins, unknown JSON transport and error handling.
[^v2]: `artifacts/api-server/src/routes/inventory.ts:35–56,66–147` — sorted v2 query, loose response cast, mapping, writes and response.
[^legacy]: `artifacts/api-server/src/routes/inventory.ts:150–196` — legacy envelope/cache handling and fresh-ingestion boundary.
[^cache]: `artifacts/api-server/src/lib/cache.ts:23–38` — fetch callback/cache-hit behavior and five-minute inventory TTL.
[^prices]: `artifacts/api-server/src/routes/inventory.ts:11–32,188–194`; `lib/db/src/schema/index.ts:111–128` — daily price snapshots and cached-response recording.
[^coercion]: `artifacts/api-server/src/lib/inventory-index.ts:29–50` — numeric/text coercion and source URL conversion.
[^normalizer]: `artifacts/api-server/src/lib/inventory-index.ts:104–144` — supported keys, validation and returned persistence fields.
[^upsert]: `artifacts/api-server/src/lib/inventory-index.ts:147–199,247` — deduplication, async execution, conflict update and error logging.
[^changes]: `artifacts/api-server/src/lib/inventory-index.ts:53–80` — material fields, new/reactivated classification and clock exclusion.
[^notifications]: `artifacts/api-server/src/lib/inventory-index.ts:200–245` — post-ingestion group/entity/year notifications.
[^lifecycle]: `artifacts/api-server/src/lib/inventory-index.ts:26–27,155–159,250–302` — ingestion-only maintenance, stale deactivation and pure read cutoff.
[^db]: `lib/db/src/schema/index.ts:130–160` — modeled inventory columns, clocks, inferred types and indexes.
[^qualification]: `artifacts/api-server/src/lib/inventory-qualification.ts:4–26` — default/bounds, VIN validity and persisted qualification.
[^ssr]: `artifacts/api-server/src/routes/vehicle-page.ts:1–8`; `artifacts/api-server/src/lib/persisted-vehicle-page.ts:14–39,42–69` — public persisted handler, lookup, adapter and explicit failures.
[^renderer]: `artifacts/api-server/src/lib/vehicle-page.ts:26–39,72–122,161–216,300–305,331–335` — USD/miles, source/image/location handling, seller/country assumptions and conditional image output.
[^phase2]: `artifacts/api-server/src/lib/inventory-index.ts:325–372`; `artifacts/api-server/src/routes/seo.ts:163–179,267–278` — directory grouping, projection and persisted page rendering.
[^phase3a]: `artifacts/api-server/src/lib/phase3a.ts:7–8,27–33,168–211` — threshold, taxonomy, shared predicates and persisted row retrieval.
[^phase3b]: `artifacts/api-server/src/lib/phase3b-year.ts:4–19,71–99` — Phase 3A reuse, threshold, year predicate and row retrieval.
[^search]: `artifacts/api-server/src/lib/persisted-search.ts:9–35,46–79` — exact projection, numeric/qualification predicates, read-only SELECT, ordering, timeout and coverage.
[^source-url]: `artifacts/api-server/src/lib/persisted-search.ts:38–43,61–63` — source URL safety checks and distinct canonical URL.
[^search-query]: `artifacts/api-server/src/lib/persisted-search-query.ts:13–28,73–84` — allowed keys, geography rejection and curated entity resolution.
[^cursor]: `artifacts/api-server/src/lib/persisted-search-query.ts:5–10,85–110` — bounded limit, 15-minute expiry, normalized filter/limit scope and VIN token.
[^search-limits]: `artifacts/api-server/src/routes/persisted-search.ts:13–60` — no-store, bounded per-IP/global state, concurrency and explicit failures.
[^ui]: `artifacts/autonegotiating/public/app.js:86–99,153–214` — heuristic contact derivation, recognized raw fields, image transformations, provider grouping, distance and price/history metadata.
[^saved]: `lib/db/src/schema/index.ts:27–57` — user search criteria/images and saved-listing JSON, distinct from canonical inventory.
[^favorite]: `artifacts/autonegotiating/public/app.js:3308–3319`; `artifacts/api-server/src/routes/user.ts:175–194` — transformed car JSON submission and saved listing upsert.
[^features]: `artifacts/api-server/src/routes/vehicle-features.ts:6–30` — generic model-based AI feature generation rather than observed VIN equipment.
[^vin-api]: `artifacts/api-server/src/routes/vin.ts:6–34` — separate upstream VIN requests, not free persisted enrichment.
[^samples]: `artifacts/api-server/src/persisted-vehicle-page.test.ts:15–26,47–65`; `artifacts/api-server/src/persisted-search.test.ts:18–50,62–81` — declared persisted snapshot versus synthetic fixtures, not original provider JSON.
[^image-test]: `artifacts/api-server/src/persisted-vehicle-page.test.ts:325–343` — no missing image invention in HTML/JSON-LD.
[^read-tests]: `artifacts/api-server/src/seo-read-safety.test.ts:115–156` — existing public-route read/write/upstream/scheduling assertions.
[^search-tests]: `artifacts/api-server/src/persisted-search.test.ts:52–60,124–196,363–369` — dependency boundary, offline SQL fixtures and zero-mutation/upstream/scheduling assertions.
