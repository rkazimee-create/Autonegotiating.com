import { INVENTORY_FRESHNESS_DAYS, VIN_PATTERN } from "./inventory-qualification";

/** Asking-price policy, not a statistical valuation model. No I/O or mutation. */
export const MIN_DEAL_COMPARABLES = 5;
export const MAX_DEAL_COMPARABLES = 500;
const DAY = 86_400_000;

export interface DealObservation {
  vin: string;
  make: string | null;
  model: string | null;
  trim: string | null;
  year: number | null;
  condition: string | null;
  price: number | null;
  mileage: number | null;
  active: boolean;
  lastSeen: Date;
}
export interface DealCriteria {
  make: string;
  model: string;
  trim: string;
  year: number;
  condition: string;
  mileageMin: number;
  mileageMax: number;
}
export type DealScore =
  | { status: "insufficient_data"; score: null; reason: string;
      comparableCount: number | null; countIsLowerBound: boolean; criteria: DealCriteria | null }
  | { status: "scored"; score: number; label: string; confidence: "Low" | "Moderate";
      askingPrice: number; medianPrice: number; priceDifferencePercent: number;
      comparableCount: number; criteria: DealCriteria };

const fold = (value: unknown): string => typeof value === "string" ? value.trim().toLowerCase() : "";
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const knownTrim = (value: unknown) => {
  const trim = fold(value);
  return trim && !["unknown", "n/a", "na", "not specified", "not provided"].includes(trim);
};
function qualified(row: DealObservation, now: number): boolean {
  return typeof row.vin === "string" && VIN_PATTERN.test(row.vin) &&
    row.active === true && Boolean(fold(row.make)) && Boolean(fold(row.model)) &&
    row.lastSeen instanceof Date && Number.isFinite(row.lastSeen.getTime()) &&
    row.lastSeen.getTime() >= now - INVENTORY_FRESHNESS_DAYS * DAY &&
    row.lastSeen.getTime() <= now;
}
export function insufficientDealScore(
  reason: string, comparableCount: number | null = null,
  criteria: DealCriteria | null = null, countIsLowerBound = false,
): DealScore {
  return { status: "insufficient_data", score: null, reason, comparableCount, criteria, countIsLowerBound };
}
function targetProblem(target: DealObservation, now: number): string | null {
  if (!qualified(target, now)) return "This vehicle lacks a current qualified inventory observation.";
  if (!number(target.price) || target.price <= 0) return "A valid positive asking price is required.";
  if (!knownTrim(target.trim)) return "An exact, non-placeholder trim is required for a meaningful comparison.";
  if (!number(target.year) || !Number.isInteger(target.year) ||
    target.year < 1886 || target.year > new Date(now).getUTCFullYear() + 1) {
    return "A valid model year is required.";
  }
  if (!["new", "used", "certified", "cpo"].includes(fold(target.condition))) {
    return "A recognized listing condition is required; new and used vehicles are not mixed.";
  }
  if (!number(target.mileage) || target.mileage < 0) return "Valid mileage is required; missing mileage is not treated as zero.";
  return null;
}
export function dealCriteria(target: DealObservation, now: number): DealCriteria | null {
  if (targetProblem(target, now)) return null;
  const miles = target.mileage!;
  const band = Math.max(5_000, miles * 0.20);
  return {
    make: fold(target.make), model: fold(target.model), trim: fold(target.trim),
    year: target.year!, condition: fold(target.condition),
    mileageMin: Math.max(0, miles - band), mileageMax: miles + band,
  };
}
export function isDealComparable(
  target: DealObservation, row: DealObservation, criteria: DealCriteria, now: number,
): boolean {
  return qualified(row, now) && row.vin.toUpperCase() !== target.vin.toUpperCase() &&
    fold(row.make) === criteria.make && fold(row.model) === criteria.model &&
    fold(row.trim) === criteria.trim && row.year === criteria.year &&
    fold(row.condition) === criteria.condition &&
    number(row.price) && row.price > 0 && number(row.mileage) &&
    row.mileage >= criteria.mileageMin && row.mileage <= criteria.mileageMax;
}
export function quantile(sorted: readonly number[], fraction: number): number {
  if (!sorted.length) throw new Error("A quantile requires observations");
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
}
export function scoreRelativePrice(percent: number): number {
  if (!Number.isFinite(percent)) throw new Error("A finite price difference is required");
  return Math.round(Math.max(10, Math.min(90, 50 - 2 * percent)));
}
export function dealLabel(score: number): string {
  return score >= 65 ? "Below comparable median" : score <= 35
    ? "Above comparable median" : "Near comparable median";
}
export function evaluateDealScore(
  target: DealObservation, candidates: readonly DealObservation[], now: number,
  truncated = false,
): DealScore {
  const problem = targetProblem(target, now);
  if (problem) return insufficientDealScore(problem);
  const criteria = dealCriteria(target, now)!;
  const comparable = candidates.filter((row) => isDealComparable(target, row, criteria, now));
  // Deterministic duplicate resolution: most recent observation, then price/mileage.
  // Real active_inventory is already VIN-primary-keyed.
  const unique = [...comparable].sort((a, b) =>
    a.vin.toUpperCase().localeCompare(b.vin.toUpperCase()) ||
    b.lastSeen.getTime() - a.lastSeen.getTime() ||
    a.price! - b.price! || a.mileage! - b.mileage!,
  ).filter((row, index, rows) => !index || row.vin.toUpperCase() !== rows[index - 1].vin.toUpperCase());
  const count = unique.length;
  if (truncated || count > MAX_DEAL_COMPARABLES) {
    return insufficientDealScore("The matching group exceeds the bounded comparison limit; no partial-group score is issued.",
      count, criteria, true);
  }
  if (count < MIN_DEAL_COMPARABLES) {
    return insufficientDealScore("At least five distinct qualified comparable VINs are required.", count, criteria);
  }
  const prices = unique.map((row) => row.price!).sort((a, b) => a - b);
  const medianPrice = quantile(prices, 0.5);
  if ((quantile(prices, 0.75) - quantile(prices, 0.25)) / medianPrice > 0.25) {
    return insufficientDealScore("Comparable asking prices are too dispersed for a trustworthy benchmark.", count, criteria);
  }
  const percent = (target.price! - medianPrice) / medianPrice * 100;
  if (Math.abs(percent) > 50) {
    return insufficientDealScore("The asking-price gap exceeds 50%; pricing or configuration needs manual verification.", count, criteria);
  }
  const recent = [target, ...unique].every((row) => now - row.lastSeen.getTime() <= 7 * DAY);
  const score = scoreRelativePrice(percent);
  return {
    status: "scored", score, label: dealLabel(score),
    confidence: count >= 10 && recent ? "Moderate" : "Low",
    askingPrice: target.price!, medianPrice, priceDifferencePercent: percent,
    comparableCount: count, criteria,
  };
}
