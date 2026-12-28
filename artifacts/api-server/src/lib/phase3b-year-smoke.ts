import { PHASE3B_MAX_YEAR_OFFSET, PHASE3B_MIN_YEAR } from "./phase3b-year";

export type YearSmokeCandidate = {
  make: string;
  entity: string;
  year: number;
  path: string;
};

export function normalizeSmokeOrigin(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("origin must be an http(s) origin without a path, query, credentials, or fragment");
  }
  return url.origin;
}

export function sitemapLocations(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)].map((match) =>
    match[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"),
  );
}

export function phase3bCandidateFromUrl(value: string, origin: string): YearSmokeCandidate | undefined {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.search || url.hash) return undefined;
  const match = url.pathname.match(/^\/cars\/([^/]+)\/([^/]+)\/([0-9]{4})$/);
  if (!match) return undefined;
  return {
    make: match[1],
    entity: match[2],
    year: Number(match[3]),
    path: url.pathname,
  };
}

export function excludedYearCandidates(
  qualifying: YearSmokeCandidate,
  now = new Date(),
): YearSmokeCandidate[] {
  const maximum = now.getUTCFullYear() + PHASE3B_MAX_YEAR_OFFSET;
  const years: number[] = [];
  for (let distance = 1; distance <= maximum - PHASE3B_MIN_YEAR; distance += 1) {
    for (const year of [qualifying.year - distance, qualifying.year + distance]) {
      if (year >= PHASE3B_MIN_YEAR && year <= maximum && !years.includes(year)) years.push(year);
    }
  }
  return years.map((year) => ({
    ...qualifying,
    year,
    path: `/cars/${qualifying.make}/${qualifying.entity}/${year}`,
  }));
}

export function canonicalHref(html: string): string | undefined {
  return html.match(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*\bhref=["']([^"']+)["'][^>]*>/i)?.[1] ??
    html.match(/<link\b(?=[^>]*\bhref=["']([^"']+)["'])[^>]*\brel=["']canonical["'][^>]*>/i)?.[1];
}

export function jsonLdDocuments(html: string): unknown[] {
  return [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => JSON.parse(match[1]));
}