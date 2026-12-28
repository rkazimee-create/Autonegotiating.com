import {
  canonicalHref,
  excludedYearCandidates,
  jsonLdDocuments,
  normalizeSmokeOrigin,
  phase3bCandidateFromUrl,
  sitemapLocations,
  type YearSmokeCandidate,
} from "./lib/phase3b-year-smoke";

const REQUEST_TIMEOUT_MS = 20_000;

function fail(message: string): never {
  throw new Error(message);
}

function requireStatus(response: Response, expected: number, label: string): void {
  if (response.status !== expected) fail(`${label}: expected HTTP ${expected}, received ${response.status}`);
}

async function get(origin: string, path: string): Promise<Response> {
  return fetch(`${origin}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "user-agent": "AutoNegotiating year-page production smoke check" },
  });
}

function hasJsonLdType(value: unknown, type: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasJsonLdType(item, type));
  const record = value as Record<string, unknown>;
  return record["@type"] === type ||
    (Array.isArray(record["@type"]) && record["@type"].includes(type)) ||
    Object.values(record).some((item) => hasJsonLdType(item, type));
}

async function findExcluded(
  origin: string,
  qualifying: YearSmokeCandidate,
  sitemapPaths: Set<string>,
): Promise<YearSmokeCandidate> {
  for (const candidate of excludedYearCandidates(qualifying)) {
    if (sitemapPaths.has(candidate.path)) continue;
    const response = await get(origin, candidate.path);
    if (response.status === 404) return candidate;
    if (response.status >= 500) fail(`excluded-year discovery: ${candidate.path} returned HTTP ${response.status}`);
  }
  return fail(`could not identify an excluded year beside ${qualifying.path}`);
}

export async function runPhase3bYearSmoke(originValue: string): Promise<void> {
  const origin = normalizeSmokeOrigin(originValue);
  const sitemapResponse = await get(origin, "/sitemap-static.xml");
  requireStatus(sitemapResponse, 200, "static sitemap");
  const sitemapUrls = sitemapLocations(await sitemapResponse.text());
  const sitemapPaths = new Set(sitemapUrls.flatMap((value) => {
    try {
      const url = new URL(value);
      return url.origin === origin ? [url.pathname] : [];
    } catch {
      return [];
    }
  }));
  const qualifying = sitemapUrls
    .map((value) => phase3bCandidateFromUrl(value, origin))
    .find((candidate): candidate is YearSmokeCandidate => candidate !== undefined);
  if (!qualifying) fail("static sitemap contains no qualifying year URL for this origin");

  const excluded = await findExcluded(origin, qualifying, sitemapPaths);
  const qualifyingResponse = await get(origin, qualifying.path);
  requireStatus(qualifyingResponse, 200, "qualifying year");
  const qualifyingHtml = await qualifyingResponse.text();
  if (!sitemapPaths.has(qualifying.path)) fail("qualifying year is missing from the static sitemap");
  if (sitemapPaths.has(excluded.path)) fail("excluded year unexpectedly appears in the static sitemap");
  if (canonicalHref(qualifyingHtml) !== `${origin}${qualifying.path}`) {
    fail("qualifying year canonical URL is missing or incorrect");
  }
  const jsonLd = jsonLdDocuments(qualifyingHtml);
  for (const type of ["CollectionPage", "ItemList", "BreadcrumbList"]) {
    if (!jsonLd.some((document) => hasJsonLdType(document, type))) {
      fail(`qualifying year JSON-LD is missing ${type}`);
    }
  }

  const nationalPath = `/cars/${qualifying.make}/${qualifying.entity}`;
  const nationalResponse = await get(origin, nationalPath);
  requireStatus(nationalResponse, 200, "national parent page");
  const nationalHtml = await nationalResponse.text();
  if (!nationalHtml.includes(`href="${qualifying.path}"`)) fail("national page does not link to qualifying year");
  if (nationalHtml.includes(`href="${excluded.path}"`)) fail("national page links to excluded year");

  for (const dimension of ["oregon", "price-under-50000"]) {
    const response = await get(origin, `${nationalPath}/${dimension}`);
    requireStatus(response, 404, `rejected dimension "${dimension}"`);
  }

  process.stdout.write(
    `Phase 3B year-page smoke passed\nQualifying: ${origin}${qualifying.path}\nExcluded: ${origin}${excluded.path}\n`,
  );
}

function originArgument(args: string[]): string {
  const flagIndex = args.indexOf("--origin");
  const value = flagIndex >= 0 ? args[flagIndex + 1] : args[0];
  if (!value) fail("usage: pnpm run smoke:phase3b -- --origin https://www.autonegotiating.com");
  return value;
}

runPhase3bYearSmoke(originArgument(process.argv.slice(2))).catch((error: unknown) => {
  process.stderr.write(`Phase 3B year-page smoke failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});