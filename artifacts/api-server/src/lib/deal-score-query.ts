import { and, asc, desc, eq, gt, gte, lte, ne, sql } from "drizzle-orm";
import { db, activeInventory } from "@workspace/db";
import { isDealScoreEnabled } from "./deal-score-config";
import { INVENTORY_FRESHNESS_DAYS, qualifiedInventoryWhere } from "./inventory-qualification";
import {
  dealCriteria, evaluateDealScore, insufficientDealScore, MAX_DEAL_COMPARABLES,
  type DealObservation, type DealScore,
} from "./deal-score";

let activeComparisons = 0;
export const DEAL_QUERY_CONCURRENCY = 4;
const normalizedVin = sql`upper(${activeInventory.vin}) collate "C"`;
export const dealColumns = {
  vin: activeInventory.vin, make: activeInventory.make, model: activeInventory.model,
  trim: activeInventory.trim, year: activeInventory.year, condition: activeInventory.condition,
  price: activeInventory.price, mileage: activeInventory.mileage,
  active: activeInventory.active, lastSeen: activeInventory.lastSeen,
};
export function dealWhere(target: DealObservation, now: number) {
  const criteria = dealCriteria(target, now);
  if (!criteria) throw new Error("A validated target is required");
  return and(
    qualifiedInventoryWhere(new Date(now - INVENTORY_FRESHNESS_DAYS * 86_400_000)),
    lte(activeInventory.lastSeen, new Date(now)),
    ne(normalizedVin, target.vin.toUpperCase()),
    sql`lower(trim(${activeInventory.make})) = ${criteria.make}`,
    sql`lower(trim(${activeInventory.model})) = ${criteria.model}`,
    sql`lower(trim(${activeInventory.trim})) = ${criteria.trim}`,
    sql`lower(trim(${activeInventory.condition})) = ${criteria.condition}`,
    eq(activeInventory.year, criteria.year),
    gt(activeInventory.price, 0),
    gte(activeInventory.mileage, criteria.mileageMin),
    lte(activeInventory.mileage, criteria.mileageMax),
  )!;
}
/** Compile without connecting; PostgreSQL applies DISTINCT ON before LIMIT. */
export function dealComparisonQuery(
  connection: Pick<typeof db, "selectDistinctOn">, target: DealObservation, now: number,
) {
  return connection.selectDistinctOn([normalizedVin], dealColumns).from(activeInventory)
    .where(dealWhere(target, now))
    .orderBy(normalizedVin, desc(activeInventory.lastSeen), asc(activeInventory.price),
      asc(activeInventory.mileage), sql`${activeInventory.vin} collate "C"`)
    .limit(MAX_DEAL_COMPARABLES + 1);
}
export async function lookupDealScore(target: DealObservation, now: number): Promise<DealScore> {
  // Before admission or transaction creation, including calls outside the VIN handler.
  if (!isDealScoreEnabled()) return insufficientDealScore("Market comparison is disabled.");
  if (!dealCriteria(target, now)) return evaluateDealScore(target, [], now);
  if (activeComparisons >= DEAL_QUERY_CONCURRENCY) {
    return insufficientDealScore("Market comparison capacity is temporarily reached. Try again later.");
  }
  activeComparisons++;
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '2000ms'`);
      return dealComparisonQuery(tx, target, now);
    }, { accessMode: "read only" });
    return evaluateDealScore(target, rows, now, rows.length > MAX_DEAL_COMPARABLES);
  } finally {
    activeComparisons--;
  }
}
