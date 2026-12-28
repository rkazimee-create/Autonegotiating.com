import { and, asc, eq, gt, gte, lte, sql } from "drizzle-orm";
import { db, activeInventory } from "@workspace/db";
import { INVENTORY_FRESHNESS_DAYS, qualifiedInventoryWhere } from "./inventory-qualification";
import { phase3aEntityWhere } from "./phase3a";
import { nextSearchCursor, type SearchQuery } from "./persisted-search-query";

export const SEARCH_STATEMENT_TIMEOUT_MS = 2000;
const canonicalOrigin = "https://www.autonegotiating.com";
const columns = {
  vin: activeInventory.vin, year: activeInventory.year,
  make: activeInventory.make, model: activeInventory.model, trim: activeInventory.trim,
  condition: activeInventory.condition, price: activeInventory.price, mileage: activeInventory.mileage,
  dealerName: activeInventory.dealerName, dealerCity: activeInventory.dealerCity,
  dealerState: activeInventory.dealerState, sourceUrl: activeInventory.sourceUrl,
  lastSeen: activeInventory.lastSeen,
};

export function searchWhere(query: SearchQuery, now: number) {
  const cutoff = new Date(now - INVENTORY_FRESHNESS_DAYS * 86_400_000);
  const predicates = [query.entity ? phase3aEntityWhere(query.entity, cutoff) : qualifiedInventoryWhere(cutoff)];
  const f = query.filters;
  for (const name of ["make", "model", "trim", "condition"] as const) {
    if (f[name] !== undefined) predicates.push(sql`lower(trim(${activeInventory[name]})) = ${f[name]}`);
  }
  if (f.year !== undefined) predicates.push(eq(activeInventory.year, f.year));
  if (f.year_min !== undefined) predicates.push(gte(activeInventory.year, f.year_min));
  if (f.year_max !== undefined) predicates.push(lte(activeInventory.year, f.year_max));
  if (f.price_min !== undefined || f.price_max !== undefined) predicates.push(gt(activeInventory.price, 0));
  if (f.price_min !== undefined) predicates.push(gte(activeInventory.price, f.price_min));
  if (f.price_max !== undefined) predicates.push(lte(activeInventory.price, f.price_max));
  if (f.mileage_max !== undefined) {
    predicates.push(gte(activeInventory.mileage, 0), lte(activeInventory.mileage, f.mileage_max));
  }
  if (query.after) predicates.push(gt(activeInventory.vin, query.after));
  return and(...predicates)!;
}

function sourceUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return ["https:", "http:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? value : null;
  } catch { return null; }
}

export async function searchPersistedVehicles(query: SearchQuery, now = Date.now()) {
  // Read-only transaction; timeout is connection-local and rolled back on exit.
  // No ingestion, maintenance, IndexNow, cache-miss fallback or external client.
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '2000ms'`);
    return tx.select(columns).from(activeInventory).where(searchWhere(query, now))
      .orderBy(asc(activeInventory.vin)).limit(query.limit + 1);
  }, { accessMode: "read only" });
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  return {
    results: page.map((row) => ({
      ...row,
      price: row.price !== null && row.price > 0 ? row.price : null,
      mileage: row.mileage !== null && row.mileage >= 0 ? row.mileage : null,
      canonicalUrl: `${canonicalOrigin}/vehicle/${encodeURIComponent(row.vin.toUpperCase())}`,
      sourceUrl: sourceUrl(row.sourceUrl),
      lastSeen: row.lastSeen.toISOString(),
    })),
    meta: {
      appliedFilters: query.filters,
      resultCount: page.length,
      limit: query.limit,
      hasMore,
      nextCursor: hasMore ? nextSearchCursor(query, page.at(-1)!.vin) : null,
      ordering: "vin_ascending" as const,
      evaluatedAt: new Date(now).toISOString(),
      freshnessDays: INVENTORY_FRESHNESS_DAYS,
      observationCutoff: new Date(now - INVENTORY_FRESHNESS_DAYS * 86_400_000).toISOString(),
      inventoryBasis: "indexed_observations" as const,
      dealerAvailabilityConfirmed: false as const,
      coverage: "Persisted observed listings only, not complete dealer inventory. Confirm availability with the dealer. Pages re-evaluate freshness; inventory can change between requests.",
    },
  };
}
