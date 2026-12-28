import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import net from "node:net";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import express from "express";
import { Pool } from "undici";
import { db, type ActiveInventory } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { PHASE3A_ENTITIES } from "./lib/phase3a";
import { INVENTORY_FRESHNESS_DAYS } from "./lib/inventory-qualification";
import { parseSearchQuery, nextSearchCursor, SEARCH_CURSOR_TTL } from "./lib/persisted-search-query";
import { createPersistedSearchRouter } from "./routes/persisted-search";

const now = Date.now();
const vin = (id: number) => `1HGCM82633A${String(id).padStart(6, "0")}`;
function row(id: number, extra: Partial<ActiveInventory> = {}): ActiveInventory {
  return {
    vin: vin(id), year: 2022, make: "BMW", model: "5 Series", trim: "M550i xDrive",
    condition: "used", price: 39_000, mileage: 10_000,
    dealerName: "Fixture Motors", dealerCity: "Portland", dealerState: "OR",
    sourceUrl: "https://dealer.example/observed-listing",
    firstSeen: new Date(now), lastSeen: new Date(now - 86_400_000),
    updatedAt: new Date(now), active: true, ...extra,
  };
}
const rows = [
  row(1, { year: 2021, price: 39_999, mileage: 50_000 }),
  row(2, { year: 2023, price: 38_000, mileage: 0 }),
  row(3, { price: 40_000, mileage: 50_001 }),
  row(4, { mileage: null }),
  row(5, { price: null }),
  row(6, { trim: "530i", price: 30_000 }),
  row(7, { trim: "M550i" }),
  row(8, { lastSeen: new Date(now - (INVENTORY_FRESHNESS_DAYS + 1) * 86_400_000) }),
  row(9, { active: false }),
  row(10, { vin: "1HGCM82633I000010" }),
  row(11, { make: null }),
  row(12, { model: "  " }),
  row(13, { year: null }),
  row(14, { price: 0, mileage: 0 }),
  row(15, { price: -10, mileage: -1 }),
  row(16, { make: "Audi", model: "A4", trim: "Premium" }),
  row(17, { condition: "new", year: 2023, price: 32_000 }),
  row(18, { sourceUrl: "javascript:alert(1)", dealerCity: null, dealerState: null }),
  row(19, { make: " bMw ", model: " 5 series ", trim: " m550i XDRIVE " }),
  ...PHASE3A_ENTITIES.map((entity, index) =>
    row(30 + index, { model: entity.model, trim: entity.trims[0]!, year: 2024 })),
];

test("search dependency paths contain no upstream, ingestion, maintenance or IndexNow entry points", () => {
  for (const path of [
    "lib/persisted-search.ts", "lib/persisted-search-query.ts", "routes/persisted-search.ts",
    "lib/phase3a.ts", "lib/inventory-qualification.ts", "lib/static-trims.ts", "lib/cars-slugs.ts",
  ]) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /refreshStaleInventory|indexInventoryListings|queueIndexNow|from\s+["'][^"']*(?:autodev|inventory-index|indexnow)["']/);
  }
});

// Execute actual Drizzle-generated SELECT predicates against an isolated SQLite
// fixture. This is not a PostgreSQL connection or production inventory seeding.
// Only PostgreSQL's case-insensitive VIN regex is adapted; filters/pagination
// are evaluated as SQL, not a fixture's reimplementation of the search logic.
const sqlite = `
import json, sys, sqlite3, re, socket
def blocked(*args, **kwargs): raise AssertionError("External network forbidden")
socket.create_connection=blocked
socket.socket.connect=blocked
data=json.load(sys.stdin)
connection=sqlite3.connect(':memory:')
connection.row_factory=sqlite3.Row
connection.create_function('regexp',2,lambda pattern,value: bool(value is not None and re.search(pattern,str(value),re.I)))
names=list(data['rows'][0])
connection.execute('create table active_inventory ('+', '.join('"'+name+'" '+('INTEGER' if name in ['year','price','mileage','active'] else 'TEXT') for name in names)+')')
for row in data['rows']:
    connection.execute('insert into active_inventory values ('+','.join('?' for _ in names)+')',list(row.values()))
query=re.sub(r'\\$\\d+', '?',data['sql']).replace(' ~* ', ' REGEXP ')
print(json.dumps([dict(row) for row in connection.execute(query,data['params'])]))
`;
function fixtureSelect(sql: string, params: unknown[]) {
  const databaseRows = rows.map((row) => ({
    vin: row.vin, year: row.year, make: row.make, model: row.model, trim: row.trim,
    condition: row.condition, price: row.price, mileage: row.mileage,
    dealer_name: row.dealerName, dealer_city: row.dealerCity, dealer_state: row.dealerState,
    source_url: row.sourceUrl, last_seen: row.lastSeen.toISOString(), active: row.active,
  }));
  const result = spawnSync("python3", ["-c", sqlite], {
    input: JSON.stringify({ sql, params, rows: databaseRows }), encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>[];
}

test("query validation, curated source of truth and cursor scope", async (t) => {
  for (const entity of PHASE3A_ENTITIES) {
    await t.test(`existing registry: ${entity.slug}`, () => {
      const query = parseSearchQuery(`make=BMW&entity=${entity.slug}`, now);
      assert.equal(query.entity, entity, "uses the existing object/registry, not a duplicated taxonomy");
      assert.equal(query.filters.model, entity.model.toLowerCase());
    });
  }
  await t.test("defaults, normalized exact text, decimal bound, zero mileage", () => {
    const query = parseSearchQuery("make=%20BMW%20&price_max=39999.99&mileage_max=0", now);
    assert.equal(query.limit, 20);
    assert.equal(query.filters.make, "bmw");
    assert.equal(query.filters.price_max, 39999.99);
    assert.equal(query.filters.mileage_max, 0);
  });
  await t.test("cursor survives reordered/equivalent parameters and preserves expiry", () => {
    const query = parseSearchQuery("make=BMW&entity=M550i&year_min=2021&limit=2", now);
    const cursor = nextSearchCursor(query, vin(2));
    const next = parseSearchQuery(`model=5%20Series&year_min=2021&entity=m550i&make=bmw&limit=2&cursor=${cursor}`, now + 10);
    assert.equal(next.after, vin(2));
    assert.equal(next.expiresAt, query.expiresAt);
    assert.throws(() => parseSearchQuery(`make=BMW&entity=M550i&year_min=2022&limit=2&cursor=${cursor}`, now));
    assert.throws(() => parseSearchQuery(`make=BMW&entity=M550i&year_min=2021&limit=3&cursor=${cursor}`, now));
    assert.throws(() => parseSearchQuery(`make=BMW&entity=M550i&year_min=2021&limit=2&cursor=${cursor}`, now + SEARCH_CURSOR_TTL));
  });
});

test("real public search route: SQL correctness, pagination and zero side effects", async (t) => {
  const counters = { selects: 0, transactions: 0, settings: 0, writes: 0, timers: 0, network: 0 };
  const originalTransaction = db.transaction;
  const select = db.select.bind(db);
  const writeOriginals = ["insert", "update", "delete"].map((name) => [name, Object.getOwnPropertyDescriptor(db, name)] as const);
  const originalFetch = globalThis.fetch;
  const originalTimer = globalThis.setTimeout;
  const originalRequest = Pool.prototype.request;
  const originalConnect = net.Socket.prototype.connect;
  const fixtureBefore = JSON.stringify(rows);
  const app = express();
  app.use("/api", createPersistedSearchRouter());
  app.use("/validation", createPersistedSearchRouter());
  app.use("/global", (req, _res, next) => {
    // Fixture-only distinct socket identities, never production proxy trust.
    Object.defineProperty(req, "ip", { value: req.get("x-fixture-ip") });
    next();
  }, createPersistedSearchRouter());
  // Independent router instance for rate-limit checks; same implementation.
  app.use("/rate", createPersistedSearchRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as net.AddressInfo).port;
  let failDatabase = false;
  let blockDatabase = false;
  const releaseDatabase: Array<() => void> = [];
  (db as any).transaction = async (callback: (tx: any) => Promise<unknown>, options: unknown) => {
    assert.deepEqual(options, { accessMode: "read only" });
    counters.transactions++;
    if (failDatabase) throw Object.assign(new Error("synthetic timeout"), { code: "57014" });
    if (blockDatabase) await new Promise<void>((resolve) => { releaseDatabase.push(resolve); });
    return callback({
      execute: async (statement: any) => {
        const compiled = new PgDialect().sqlToQuery(statement);
        assert.equal(compiled.sql, "set local statement_timeout = '2000ms'");
        counters.settings++;
      },
      select: (fields: Record<string, { name: string }>) => {
        counters.selects++;
        const builder = select(fields as any) as any;
        let current = builder;
        const proxy: any = new Proxy({}, {
          get(_target, key) {
            if (key === "then") {
              const { sql, params } = current.toSQL();
              assert.match(sql, /^select /i);
              assert.ok(Number(params.at(-1)) <= 51, "limit+1 remains bounded");
              const selected = fixtureSelect(sql, params).map((row) => Object.fromEntries(
                Object.entries(fields).map(([key, field]) => [key, key === "lastSeen" ? new Date(row[field.name] as string) : row[field.name]]),
              ));
              return Promise.resolve(selected).then.bind(Promise.resolve(selected));
            }
            return (...args: unknown[]) => { current = current[key](...args); return proxy; };
          },
        });
        return proxy;
      },
    });
  };
  for (const name of ["insert", "update", "delete"]) Object.defineProperty(db, name, {
    configurable: true, value: () => { counters.writes++; throw new Error("Inventory write forbidden"); },
  });
  globalThis.fetch = (async () => { counters.network++; throw new Error("External fetch forbidden"); }) as typeof fetch;
  Pool.prototype.request = (async () => { counters.network++; throw new Error("External request forbidden"); }) as typeof Pool.prototype.request;
  globalThis.setTimeout = (() => { counters.timers++; throw new Error("Scheduling forbidden"); }) as unknown as typeof setTimeout;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!first || typeof first !== "object" || first.host !== "127.0.0.1") {
      counters.network++;
      throw new Error("Non-loopback connection forbidden");
    }
    return (originalConnect as any).apply(this, args);
  } as typeof originalConnect;
  function request(query: string, prefix = "/api", ip?: string, method = "GET"): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: `${prefix}/search/vehicles?${query}`, method, agent: false, headers: ip ? { "x-fixture-ip": ip } : {} }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body: body ? JSON.parse(body) : undefined, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const ids = (response: any) => response.body.results.map((row: any) => row.vin);
  try {
    await t.test("2021–2023 BMW M550i xDrive strictly under $40k with mileage cap", async () => {
      const response = await request("make=BMW&entity=M550i&year_min=2021&year_max=2023&price_max=39999.99&mileage_max=50000&condition=used");
      assert.equal(response.status, 200);
      assert.deepEqual(ids(response), [vin(1), vin(2), vin(18), vin(19)]);
      assert.equal(response.body.meta.appliedFilters.model, "5 series");
      assert.equal(response.body.meta.dealerAvailabilityConfirmed, false);
      assert.equal(response.body.meta.inventoryBasis, "indexed_observations");
      assert.equal(response.body.results[0].canonicalUrl, `https://www.autonegotiating.com/vehicle/${vin(1)}`);
      assert.equal(response.body.results[0].sourceUrl, rows[0]!.sourceUrl);
      assert.equal(response.body.results.find((r: any) => r.vin === vin(18)).sourceUrl, null);
      assert.equal(response.body.results[0].lastSeen, rows[0]!.lastSeen.toISOString());
    });
    await t.test("all six curated mappings filter exact approved trims", async () => {
      for (const entity of PHASE3A_ENTITIES) {
        const response = await request(`make=BMW&entity=${entity.slug}&year=2024`);
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 1);
        assert.equal(response.body.results[0].trim, entity.trims[0]);
      }
    });
    await t.test("exact make/model and trim without fuzzy matching", async () => {
      const response = await request("make=bmw&model=5%20Series&trim=530i&year=2022");
      assert.deepEqual(ids(response), [vin(6)]);
      const broad = await request("make=BMW&model=5%20Series&year=2022");
      assert.ok(ids(broad).includes(vin(6)) && ids(broad).includes(vin(7)));
      const entity = await request("make=BMW&entity=M550i&year=2022");
      assert.ok(!ids(entity).includes(vin(6)) && !ids(entity).includes(vin(7)));
    });
    await t.test("condition and inclusive min/max prices", async () => {
      const response = await request("make=BMW&entity=M550i&condition=new&price_min=32000&price_max=32000");
      assert.deepEqual(ids(response), [vin(17)]);
      const boundary = await request("price_min=40000&price_max=40000");
      assert.deepEqual(ids(boundary), [vin(3)]);
    });
    await t.test("zero mileage valid; missing mileage excluded; zero/negative prices unknown", async () => {
      const response = await request("mileage_max=0");
      assert.deepEqual(ids(response), [vin(2), vin(14)]);
      assert.equal(response.body.results[1].price, null);
      const priced = await request("price_min=0&price_max=40000&limit=50");
      for (const missing of [5, 14, 15]) assert.ok(!ids(priced).includes(vin(missing)));
      const mileage = await request("mileage_max=100000");
      assert.ok(!ids(mileage).includes(vin(4)) && !ids(mileage).includes(vin(15)));
    });
    await t.test("qualification excludes stale/inactive/invalid VIN/missing identity", async () => {
      const response = await request("limit=50");
      assert.equal(response.status, 200);
      for (const id of [8, 9, 10, 11, 12]) assert.ok(!ids(response).includes(rows[id - 1]!.vin));
      assert.ok(ids(response).includes(vin(13)), "unknown year is allowed without a year constraint");
      const knownYear = await request("year_min=1886&limit=50");
      assert.ok(!ids(knownYear).includes(vin(13)));
      assert.equal(response.body.meta.freshnessDays, INVENTORY_FRESHNESS_DAYS);
    });
    await t.test("missing optional fields are explicit null, not fabricated", async () => {
      const response = await request("limit=50");
      assert.equal(response.body.results.find((r: any) => r.vin === vin(5)).price, null);
      assert.equal(response.body.results.find((r: any) => r.vin === vin(4)).mileage, null);
      assert.equal(response.body.results.find((r: any) => r.vin === vin(18)).dealerCity, null);
    });
    await t.test("stable keyset traversal without duplicates, gaps or OFFSET", async () => {
      const baseline = await request("make=BMW&limit=50");
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const response = await request(`make=BMW&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        assert.equal(response.status, 200);
        assert.ok(response.body.results.length <= 2);
        seen.push(...ids(response));
        cursor = response.body.meta.nextCursor;
        assert.equal(response.body.meta.hasMore, cursor !== null);
      } while (cursor);
      assert.deepEqual(seen, ids(baseline));
      assert.equal(new Set(seen).size, seen.length);
    });
    await t.test("empty results do not trigger a live fallback", async () => {
      const response = await request("make=NoSuchMake");
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.results, []);
      assert.equal(response.body.meta.hasMore, false);
      assert.equal(response.body.meta.nextCursor, null);
    });
    await t.test("HEAD is bodyless; unsupported POST is rejected before SQL/authentication", async () => {
      const head = await request("make=NoSuchMake", "/validation", undefined, "HEAD");
      assert.equal(head.status, 200);
      assert.equal(head.body, undefined);
      const before = counters.selects;
      const post = await request("", "/validation", undefined, "POST");
      assert.equal(post.status, 405);
      assert.equal(post.headers.allow, "GET, HEAD");
      assert.equal(counters.selects, before);
    });
    await t.test("malformed/conflicting/unsupported parameters fail before SQL", async () => {
      const before = counters.selects;
      for (const query of [
        "year=2022&year_min=2021", "year_min=2023&year_max=2021",
        "price_min=50000&price_max=40000", "limit=51", "limit=0", "limit=1.5",
        "year=-1", "year=9999", "price_max=NaN", "price_max=1e4", "price_max=1.234",
        "mileage_max=-1", "condition=certified", "make=BMW&make=Audi", "make=",
        "model=%25", "trim=M550*", "sql=select", "cursor=bad", "cursor=",
        "entity=M550i", "make=Audi&entity=M550i", "make=BMW&entity=bogus",
        "make=BMW&entity=M550i&model=3%20Series", "make=BMW&entity=M550i&trim=530i", "make=BMW&entity=-m550i-",
        "zip=97201", "radius=50", "zip=97201&radius=50", "state=OR", "lat=45",
        `make=${"a".repeat(81)}`, `make=${"a".repeat(2049)}`,
      ]) {
        const response = await request(query, "/validation");
        assert.equal(response.status, 400, `${query}: ${response.status}`);
        assert.equal(typeof response.body.error.message, "string");
        if (query.startsWith("zip=") || query.startsWith("radius=")) {
          assert.match(response.body.error.message, /Geographic filtering.*not currently supported/);
        }
        assert.throws(() => parseSearchQuery(query));
      }
      assert.equal(counters.selects, before);
    });
    await t.test("database failure fails explicitly without fallback or retry", async () => {
      failDatabase = true;
      const response = await request("", "/rate");
      failDatabase = false;
      assert.equal(response.status, 503);
      assert.equal(response.body.error.code, "SEARCH_UNAVAILABLE");
    });
    await t.test("concurrency ceiling rejects excess work before database access", async () => {
      blockDatabase = true;
      const requests = Array.from({ length: 4 }, () => request("", "/rate"));
      while (releaseDatabase.length < 4) await new Promise<void>((resolve) => setImmediate(resolve));
      const excess = await request("", "/rate");
      assert.equal(excess.status, 503);
      assert.equal(excess.body.error.code, "SEARCH_BUSY");
      blockDatabase = false;
      releaseDatabase.forEach((release) => release());
      await Promise.all(requests);
    });
    await t.test("rate limiting bounds invalid-request floods without database reads", async () => {
      const before = counters.selects;
      let limited = false;
      for (let i = 0; i < 61; i++) {
        const response = await request("zip=97201", "/rate");
        if (response.status === 429) {
          limited = true;
          assert.ok(Number(response.headers["retry-after"]) >= 1);
        } else assert.equal(response.status, 400);
      }
      assert.ok(limited);
      assert.equal(counters.selects, before);
    });
    await t.test("process-wide rate ceiling applies across distinct callers", async () => {
      const before = counters.selects;
      for (let i = 0; i < 301; i++) {
        const response = await request("zip=97201", "/global", `fixture-${i}`);
        assert.equal(response.status, i < 300 ? 400 : 429);
      }
      assert.equal(counters.selects, before);
    });
    assert.equal(counters.writes, 0);
    assert.equal(counters.timers, 0, "no IndexNow or maintenance scheduling");
    assert.equal(counters.network, 0, "zero external/Auto.dev connections");
    assert.ok(counters.selects > 0);
    assert.equal(counters.settings, counters.selects);
    assert.equal(JSON.stringify(rows), fixtureBefore, "including lastSeen and updatedAt, fixtures remain unchanged");
    console.log("SEARCH_READ_SAFETY: external=0 Auto.dev=0 inventoryWrites=0 scheduled=0 freshnessMutations=0");
  } finally {
    db.transaction = originalTransaction;
    for (const [name, descriptor] of writeOriginals) {
      if (descriptor) Object.defineProperty(db, name, descriptor);
      else delete (db as any)[name];
    }
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimer;
    Pool.prototype.request = originalRequest;
    net.Socket.prototype.connect = originalConnect;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
