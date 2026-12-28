import { createHash } from "node:crypto";
import type { VehicleSearchFilters } from "@workspace/api-zod";
import { findPhase3aEntity, type Phase3Entity } from "./phase3a";

export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_CURSOR_TTL = 15 * 60_000;
export type SearchFilters = VehicleSearchFilters;
export type SearchQuery = {
  filters: SearchFilters; limit: number; entity?: Phase3Entity;
  after?: string; expiresAt: number; scope: string;
};
export class SearchValidationError extends Error {}
const allowed = new Set([
  "make", "model", "entity", "trim", "year", "year_min", "year_max",
  "price_min", "price_max", "mileage_max", "condition", "limit", "cursor",
]);
const geographic = new Set(["zip", "zipcode", "postal_code", "radius", "radius_miles", "lat", "lon", "latitude", "longitude", "city", "state"]);
const fold = (value: string) => value.trim().toLowerCase();
function invalid(message: string): never { throw new SearchValidationError(message); }

export function parseSearchQuery(raw: string, now = Date.now()): SearchQuery {
  if (raw.length > 2048) invalid("Query string exceeds the 2048-character limit.");
  const params = new URLSearchParams(raw);
  for (const [name] of params) {
    if (geographic.has(name)) invalid(`Geographic filtering (${name}) is not currently supported; ZIP/radius search is deferred.`);
    if (!allowed.has(name)) invalid(`Unsupported parameter: ${name}.`);
    if (params.getAll(name).length !== 1) invalid(`Supply ${name} only once.`);
  }
  const filters: SearchFilters = {};
  for (const name of ["make", "model", "trim"] as const) {
    const value = params.get(name);
    if (value === null) continue;
    if (value.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N} ./'()+-]*$/u.test(value.trim())) {
      invalid(`${name} must be an exact identity of 1–80 characters; wildcards and expressions are unsupported.`);
    }
    filters[name] = fold(value);
  }
  function number(name: string, max: number, min = 0, decimal = false): number | undefined {
    const rawValue = params.get(name);
    if (rawValue === null) return undefined;
    if (!(decimal ? /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/ : /^(?:0|[1-9]\d*)$/).test(rawValue)) {
      invalid(`${name} must be a nonnegative ${decimal ? "decimal (at most two fractional digits)" : "integer"}.`);
    }
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < min || value > max) invalid(`${name} must be between ${min} and ${max}.`);
    return value;
  }
  const maxYear = new Date(now).getUTCFullYear() + 2;
  for (const name of ["year", "year_min", "year_max"] as const) {
    const value = number(name, maxYear, 1886);
    if (value !== undefined) filters[name] = value;
  }
  for (const name of ["price_min", "price_max"] as const) {
    const value = number(name, 10_000_000, 0, true);
    if (value !== undefined) filters[name] = value;
  }
  const mileage = number("mileage_max", 10_000_000);
  if (mileage !== undefined) filters.mileage_max = mileage;
  if (filters.year !== undefined && (filters.year_min !== undefined || filters.year_max !== undefined)) {
    invalid("year cannot be combined with year_min or year_max.");
  }
  for (const [min, max] of [["year_min", "year_max"], ["price_min", "price_max"]] as const) {
    if (filters[min] !== undefined && filters[max] !== undefined && filters[min]! > filters[max]!) {
      invalid(`${min} cannot exceed ${max}.`);
    }
  }
  if (params.has("condition")) {
    const value = fold(params.get("condition")!);
    if (value !== "new" && value !== "used") invalid("condition must be new or used.");
    filters.condition = value;
  }
  let entity: Phase3Entity | undefined;
  if (params.has("entity")) {
    const value = params.get("entity")!;
    if (!filters.make) invalid("entity requires make.");
    if (!/^[a-z0-9-]{1,40}$/i.test(value)) invalid("entity must be an approved curated entity slug, such as m550i.");
    entity = findPhase3aEntity(filters.make!, value);
    if (!entity || entity.slug !== value.toLowerCase()) invalid("No approved curated entity exists for this make/entity combination.");
    if (filters.model && filters.model !== fold(entity.model)) invalid("model conflicts with the curated entity.");
    if (filters.trim && !entity.trims.some((trim) => fold(trim) === filters.trim)) invalid("trim conflicts with the curated entity.");
    filters.make = fold(entity.make);
    filters.model = fold(entity.model);
    filters.entity = entity.slug;
  }
  const limit = number("limit", SEARCH_MAX_LIMIT, 1) ?? 20;
  const normalized = Object.fromEntries(Object.entries(filters).sort(([a], [b]) => a.localeCompare(b)));
  const scope = createHash("sha256").update(JSON.stringify({ filters: normalized, limit })).digest("hex");
  let after: string | undefined;
  let expiresAt = now + SEARCH_CURSOR_TTL;
  if (params.has("cursor")) {
    const token = params.get("cursor")!;
    if (!/^[A-Za-z0-9_-]{1,600}$/.test(token)) invalid("Malformed cursor.");
    try {
      const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
      if (!decoded || decoded.v !== 1 || decoded.scope !== scope ||
          typeof decoded.vin !== "string" || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(decoded.vin) ||
          !Number.isSafeInteger(decoded.expiresAt) || decoded.expiresAt <= now ||
          decoded.expiresAt > now + SEARCH_CURSOR_TTL) invalid("Cursor is expired or does not match the filters and limit.");
      after = decoded.vin;
      expiresAt = decoded.expiresAt;
    } catch (error) {
      if (error instanceof SearchValidationError) throw error;
      invalid("Malformed cursor.");
    }
  }
  return { filters, limit, entity, after, expiresAt, scope };
}

export function nextSearchCursor(query: SearchQuery, vin: string): string {
  return Buffer.from(JSON.stringify({ v: 1, scope: query.scope, vin, expiresAt: query.expiresAt })).toString("base64url");
}
