import { Router, type IRouter } from "express";
import {
  qualifiedInventoryCount,
  qualifiedInventoryGroups,
  qualifiedInventoryPage,
  qualifiedVehicleShard,
} from "../lib/inventory-index";
import {
  directorySlug,
  modelFamilySitemapUrls,
  resolveInventoryGroup,
  sluggedInventoryGroups,
} from "../lib/cars-slugs";
import {
  findPhase3aEntity,
  phase3aEntityUrl,
  phase3aEntityPageDecision,
  PHASE3A_PAGE_SIZE,
  qualifiedPhase3aEntitySummary,
  phase3aSitemapUrls,
  qualifiedPhase3aEntityRows,
  qualifyingPhase3aEntities,
  renderPhase3aPage,
  suppressPhase3aModelCollisions,
} from "../lib/phase3a";
import {
  phase3bYearEntity,
  phase3bYearPageDecision,
  phase3bYearPath,
  qualifiedPhase3bYearCount,
  qualifyingPhase3bYearEntities,
  qualifiedPhase3bYearEntitiesForNational,
  qualifiedPhase3bYearRows,
  qualifiedPhase3bYearSummary,
  renderPhase3bYearPage,
  phase3bYearSitemapUrls,
} from "../lib/phase3b-year";

const router: IRouter = Router();
const ORIGIN = "https://www.autonegotiating.com";
const SHARD_SIZE = 49_000;
const CARS_PAGE_SIZE = 100;
const MAX_PAGE = 10_000;


function escapeXml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function numericField(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function xmlDocument(content: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>${content}`;
}

const STATIC_URLS = [
  { path: "/", lastmod: "2026-07-02", changefreq: "daily", priority: "1.0" },
  { path: "/deal-intelligence.html", lastmod: "2026-07-02", changefreq: "weekly", priority: "0.8" },
  { path: "/trade-intelligence.html", lastmod: "2026-07-02", changefreq: "weekly", priority: "0.8" },
  { path: "/cars", lastmod: "2026-07-02", changefreq: "daily", priority: "0.8" },
];

function renderStaticSitemap(): string {
  const urls = STATIC_URLS.map((item) => `<url><loc>${escapeXml(`${ORIGIN}${item.path}`)}</loc>` +
    `<lastmod>${item.lastmod}</lastmod><changefreq>${item.changefreq}</changefreq>` +
    `<priority>${item.priority}</priority></url>`).join("");
  return xmlDocument(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
}

router.get("/sitemap-static.xml", async (req, res): Promise<void> => {
  try {
    const groups = await qualifiedInventoryGroups();
    const entities = await qualifyingPhase3aEntities(groups);
    const urls = [
      ...modelFamilySitemapUrls(groups, ORIGIN),
      ...phase3aSitemapUrls(entities, new Map(entities.map((entity) =>
        [`${entity.make.toLowerCase()}\0${entity.slug}`, true])), groups),
      ...phase3bYearSitemapUrls(await qualifyingPhase3bYearEntities()),
    ]
      .map((url) => `<url><loc>${escapeXml(url)}</loc></url>`).join("");
    res.type("application/xml").send(renderStaticSitemap().replace("</urlset>", `${urls}</urlset>`));
  } catch (err) {
    req.log.error({ err }, "static sitemap generation failed");
    res.status(503).type("text").send("Sitemap temporarily unavailable");
  }
});

router.get("/sitemap.xml", async (req, res): Promise<void> => {
  try {
    const count = await qualifiedInventoryCount();
    const shardCount = Math.ceil(count / SHARD_SIZE);
    const entries = [
      `<sitemap><loc>${ORIGIN}/sitemap-static.xml</loc></sitemap>`,
      ...Array.from({ length: shardCount }, (_, index) =>
        `<sitemap><loc>${ORIGIN}/sitemap-vehicles/${index + 1}.xml</loc></sitemap>`,
      ),
    ].join("");
    res.type("application/xml").send(xmlDocument(
      `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sitemapindex>`,
    ));
  } catch (err) {
    req.log.error({ err }, "sitemap index generation failed");
    res.status(503).type("text").send("Sitemap temporarily unavailable");
  }
});

router.get("/sitemap-vehicles/:shard.xml", async (req, res): Promise<void> => {
  const shard = Number(req.params.shard);
  if (!Number.isInteger(shard) || shard < 1) {
    res.status(404).type("text").send("Sitemap shard not found");
    return;
  }
  try {
    const count = await qualifiedInventoryCount();
    const offset = (shard - 1) * SHARD_SIZE;
    if (offset >= count) {
      res.status(404).type("text").send("Sitemap shard not found");
      return;
    }
    const vehicles = await qualifiedVehicleShard(offset, SHARD_SIZE);
    const urls = vehicles.map((vehicle) => `<url><loc>${
      escapeXml(`${ORIGIN}/vehicle/${encodeURIComponent(vehicle.vin)}`)
    }</loc><lastmod>${escapeXml(vehicle.updatedAt.toISOString().slice(0, 10))}</lastmod></url>`).join("");
    res.type("application/xml").send(xmlDocument(
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
    ));
  } catch (err) {
    req.log.error({ err, shard }, "vehicle sitemap generation failed");
    res.status(503).type("text").send("Sitemap temporarily unavailable");
  }
});

function pageNumber(value: unknown): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw == null || raw === "") return 1;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_PAGE ? parsed : null;
}

function shell(title: string, description: string, canonical: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(canonical)}"><style>
body{font-family:system-ui,sans-serif;line-height:1.5;color:#1a1a18;background:#fafaf7;margin:0}
header{background:#fff;border-bottom:1px solid #e8e8e2;padding:18px 24px}header a{color:#1a1a18;text-decoration:none;font-weight:700;font-size:22px}
main{max-width:1000px;margin:auto;padding:32px 24px 60px}h1,h2,h3{font-family:Georgia,serif}h1{font-size:40px}
section{background:#fff;border:1px solid #e8e8e2;border-radius:10px;padding:16px 20px;margin:16px 0}
ul{padding-left:20px}a{color:#a34a12}li{margin:6px 0}small{color:#777}
</style></head><body><header><a href="${ORIGIN}/">AutoNegotiating.com</a></header><main>${body}</main></body></html>`;
}

router.get("/cars", async (req, res): Promise<void> => {
  try {
    const groups = sluggedInventoryGroups(await qualifiedInventoryGroups());
    const phase3Entities = await qualifyingPhase3aEntities(groups);
    const content = groups.map((group) => {
      const href = `/cars/${group.makeSlug}/${group.modelSlug}`;
      return `<li><a href="${escapeHtml(href)}">${escapeHtml(`${group.make} ${group.model}`)}</a> ` +
        `<small>(${group.count} vehicle${group.count === 1 ? "" : "s"})</small></li>`;
    }).join("");
    res.type("html").send(shell("Active Cars for Sale | AutoNegotiating.com",
      "Browse active vehicle listings by make and model.",
      `${ORIGIN}/cars`,
      `<nav><a href="${ORIGIN}/">Home</a></nav><h1>Active cars for sale</h1>` +
      `<p>Browse currently indexed vehicle listings by make and model.</p><ul>${content || "<li>No active vehicle listings are currently indexed.</li>"}</ul>` +
      (phase3Entities.length ? `<section><h2>Popular available models</h2><ul>${phase3Entities.map((entity) =>
        `<li><a href="${escapeHtml(phase3aEntityUrl(entity))}">${escapeHtml(entity.name)}</a></li>`).join("")}</ul></section>` : "")));
  } catch (err) {
    req.log.error({ err }, "cars directory generation failed");
    res.status(503).type("text").send("Inventory directory temporarily unavailable");
  }
});

router.get("/cars/:make/:shopperEntity/:dimension", async (req, res): Promise<void> => {
  const page = pageNumber(req.query.page);
  if (!page) {
    res.status(400).type("text").send("Invalid page");
    return;
  }
  const candidate = phase3bYearEntity(
    String(req.params.make || "").trim(),
    String(req.params.shopperEntity || "").trim(),
    String(req.params.dimension || ""),
  );
  if (!candidate) {
    res.status(404).type("text").send("Inventory year page not found");
    return;
  }
  try {
    const totalCount = await qualifiedPhase3bYearCount(candidate);
    const decision = phase3bYearPageDecision(req.path, candidate, totalCount, page);
    if (decision.kind === "not-found") {
      res.status(404).type("text").send("Inventory year page not found");
      return;
    }
    if (decision.kind === "redirect") {
      res.redirect(308, `${decision.location}`);
      return;
    }
    const rows = await qualifiedPhase3bYearRows(candidate, decision.offset, 100);
    const summary = await qualifiedPhase3bYearSummary(candidate);
    res.type("html").send(renderPhase3bYearPage(candidate, rows, totalCount, page, summary));
  } catch (err) {
    req.log.error({ err, candidate, page }, "year inventory page generation failed");
    res.status(503).type("text").send("Inventory directory temporarily unavailable");
  }
});

router.get("/cars/:make/:model", async (req, res): Promise<void> => {
  const page = pageNumber(req.query.page);
  if (!page) {
    res.status(400).type("text").send("Invalid page");
    return;
  }
  const requestedMake = String(req.params.make || "").trim();
  const requestedModel = String(req.params.model || "").trim();
  if (!requestedMake || !requestedModel) {
    res.status(404).type("text").send("Inventory directory page not found");
    return;
  }
  try {
    const groups = sluggedInventoryGroups(await qualifiedInventoryGroups());
    const requestedMakeSlug = directorySlug(requestedMake);
    const requestedModelSlug = directorySlug(requestedModel);
    const resolved = resolveInventoryGroup(groups, requestedMakeSlug, requestedModelSlug);
    const group = resolved?.group;
    if (!group) {
      const entity = suppressPhase3aModelCollisions(
        findPhase3aEntity(requestedMake, requestedModel) ? [findPhase3aEntity(requestedMake, requestedModel)!] : [],
        groups.filter((candidate) => candidate.makeSlug === requestedMakeSlug),
      )[0];
      if (entity) {
        const summary = await qualifiedPhase3aEntitySummary(entity);
        const totalCount = summary.totalCount;
        const decision = phase3aEntityPageDecision(req.path, entity, totalCount, page);
        if (decision.kind === "redirect") {
          res.redirect(308, decision.location);
          return;
        }
        if (decision.kind === "render") {
          const rows = await qualifiedPhase3aEntityRows(entity, decision.offset, PHASE3A_PAGE_SIZE);
          const yearCandidates = (await qualifiedPhase3bYearEntitiesForNational(entity))
            .map((candidate) => `<li><a href="${escapeHtml(phase3bYearPath(candidate.entity, candidate.year))}">${escapeHtml(`${candidate.year} ${entity.name}`)}</a></li>`)
            .join("");
          res.type("html").send(renderPhase3aPage(entity, rows, totalCount, page, summary, yearCandidates));
          return;
        }
        if (decision.kind === "not-found") {
            res.status(404).type("text").send("Inventory directory page not found");
            return;
        }
      }
      res.status(404).type("text").send("Inventory directory page not found");
      return;
    }
    const base = `/cars/${group.makeSlug}/${group.modelSlug}`;
    if (resolved.redirect || req.path !== base) {
      res.redirect(308, `${base}${page > 1 ? `?page=${page}` : ""}`);
      return;
    }
    const offset = (page - 1) * CARS_PAGE_SIZE;
    const vehicles = await qualifiedInventoryPage(group.make, group.model, offset, CARS_PAGE_SIZE);
    if (!vehicles.length) {
      res.status(404).type("text").send("Inventory directory page not found");
      return;
    }
    const links = vehicles.map((listing) => {
      const label = [listing.year, listing.make, listing.model, listing.trim]
        .filter((value) => value != null && String(value).trim() !== "")
        .join(" ");
      const facts: string[] = [];
      const price = numericField(listing.price);
      if (price !== null && price > 0) {
        facts.push(`Price: ${price.toLocaleString("en-US", {
          style: "currency", currency: "USD", maximumFractionDigits: 2,
        })}`);
      }
      const mileage = numericField(listing.mileage);
      if (mileage !== null && mileage >= 0) {
        facts.push(`Mileage: ${mileage.toLocaleString("en-US")} miles`);
      }
      const dealer = [listing.dealerName, listing.dealerCity, listing.dealerState]
        .filter((value) => value != null && String(value).trim() !== "")
        .map(String);
      if (dealer.length) facts.push(dealer.join(", "));
      const href = `${ORIGIN}/vehicle/${encodeURIComponent(listing.vin)}`;
      return `<li><a href="${escapeHtml(href)}">${escapeHtml(label || `${group.make} ${group.model}`)}</a>` +
        (facts.length ? ` <small>${facts.map(escapeHtml).join(" · ")}</small>` : "") + `</li>`;
    }).join("");
    const pagination = [
      page > 1 ? `<a href="${escapeHtml(`${base}?page=${page - 1}`)}">Previous</a>` : "",
      vehicles.length === CARS_PAGE_SIZE ? ` <a href="${escapeHtml(`${base}?page=${page + 1}`)}">Next</a>` : "",
    ].filter(Boolean).join(" · ");
    const relatedEntities = (await qualifyingPhase3aEntities(groups))
      .filter((entity) => directorySlug(entity.make) === group.makeSlug && directorySlug(entity.model) === group.modelSlug);
    res.type("html").send(shell(`${group.make} ${group.model} for Sale | AutoNegotiating.com`,
      `Active ${group.make} ${group.model} vehicle listings.`,
      `${ORIGIN}${base}${page > 1 ? `?page=${page}` : ""}`,
      `<nav><a href="${ORIGIN}/cars">All active cars</a></nav><h1>${escapeHtml(`${group.make} ${group.model}`)}</h1>` +
      `<p>Active vehicle listings${page > 1 ? ` · page ${page}` : ""}</p>` +
      `<p>Listings shown are part of AutoNegotiating's indexed inventory and reflect vehicles we have observed. Availability can change; please confirm with the dealer.</p>` +
      `<ul>${links || "<li>No active vehicle listings found.</li>"}</ul>` +
      (relatedEntities.length ? `<section><h2>Available ${escapeHtml(`${group.make} ${group.model}`)} models</h2><ul>${relatedEntities.map((entity) =>
        `<li><a href="${escapeHtml(phase3aEntityUrl(entity))}">${escapeHtml(entity.name)}</a></li>`).join("")}</ul></section>` : "") +
      (pagination ? `<nav aria-label="Pagination">${pagination}</nav>` : "")));
  } catch (err) {
    req.log.error({ err, requestedMake, requestedModel, page }, "vehicle directory page generation failed");
    res.status(503).type("text").send("Inventory directory temporarily unavailable");
  }
});

export default router;