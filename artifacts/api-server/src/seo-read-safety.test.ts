import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import http from "node:http";
import { db } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { Pool } from "undici";
import seoRouter from "./routes/seo";
import { createPersistedVehiclePageHandler } from "./lib/persisted-vehicle-page";
import { indexInventoryListings } from "./lib/inventory-index";

// Only synthetic in-memory results. No PostgreSQL connection is made.
const rows = [
  {
    vin: "1GYTEDKL5SU107838", year: 2024, make: "BMW", model: "5 Series", trim: "M550i",
    price: 40_000, mileage: 10_000, dealerName: "Fixture <Motors>",
    dealerCity: "Portland & West", dealerState: "<OR>",
  },
  {
    vin: "1GYTEDKL5SU107839", year: 2021, make: "BMW", model: "5 Series", trim: null,
    price: null, mileage: null, dealerName: null, dealerCity: null, dealerState: null,
  },
  {
    vin: "1GYTEDKL5SU107840", year: 2024, make: "BMW", model: "5 Series", trim: "M550i",
    price: 35_000, mileage: 0, dealerName: "Zero Miles BMW",
    dealerCity: "Salem", dealerState: "OR",
  },
].map((row) => ({
  ...row,
  condition: "used", sourceUrl: null,
  lastSeen: new Date(), updatedAt: new Date(), firstSeen: new Date(), active: true,
  count: 3, totalCount: 3, years: [2024], usedCount: 3, newCount: 0,
}));

function installBoundaries(allowLifecycle = false) {
  const counters = { reads: 0, writes: 0, maintenance: 0, schedules: 0, upstream: 0, comparisons: 0 };
  const selectedColumns: string[][] = [];
  const originals = ["select", "insert", "update", "delete", "transaction"].map((name) => [
    name, Object.getOwnPropertyDescriptor(db, name),
  ] as const);
  const originalTimer = globalThis.setTimeout;
  const originalFetch = globalThis.fetch;
  const originalRequest = Pool.prototype.request;
  function chain(value: unknown, onWhere?: (condition: any) => void): any {
    const builder = new Proxy({}, {
      get(_object, property) {
        if (property === "then") return Promise.resolve(value).then.bind(Promise.resolve(value));
        return (...args: any[]) => {
          if (property === "where") onWhere?.(args[0]);
          return builder;
        };
      },
    });
    return builder;
  }
  Object.defineProperty(db, "select", { configurable: true, value: (fields?: Record<string, unknown>) => {
    counters.reads += 1;
    if (fields) selectedColumns.push(Object.values(fields).map((field) =>
      String((field as { name?: string })?.name || "")));
    return chain(rows);
  } });
  Object.defineProperty(db, "transaction", { configurable: true, value: async (
    callback: (tx: unknown) => Promise<unknown>, options: { accessMode: string },
  ) => {
    counters.comparisons++;
    assert.equal(options.accessMode, "read only");
    return callback({
      execute: async (statement: any) => {
        assert.equal(new PgDialect().sqlToQuery(statement).sql, "set local statement_timeout = '2000ms'");
      },
      selectDistinctOn: (_keys: unknown, fields: any) => db.select(fields),
    });
  } });
  for (const method of ["insert", "update", "delete"]) {
    Object.defineProperty(db, method, { configurable: true, value: () => {
      counters.writes += 1;
      if (!allowLifecycle) throw new Error("A public SEO read attempted a database write");
      if (method === "update") {
        counters.maintenance += 1;
        return chain([{ vin: rows[0].vin, make: "BMW", model: "5 Series" }], (condition) => {
          const query = new PgDialect().sqlToQuery(condition);
          assert.match(query.sql, /"active_inventory"\."active"/);
          assert.match(query.sql, /"active_inventory"\."last_seen"\s*</);
        });
      }
      return chain([]);
    } });
  }
  globalThis.setTimeout = ((..._args: unknown[]) => {
    counters.schedules += 1;
    if (!allowLifecycle) throw new Error("A public SEO read scheduled an IndexNow submission");
    // Deliberately never invoke the callback or submit IndexNow.
    return {} as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.fetch = (async () => {
    counters.upstream += 1;
    throw new Error("External fetch is forbidden in this fixture");
  }) as typeof fetch;
  Pool.prototype.request = (async () => {
    counters.upstream += 1;
    throw new Error("External Auto.dev request is forbidden in this fixture");
  }) as typeof Pool.prototype.request;
  return { counters, selectedColumns, restore() {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(db, name, original);
      else delete (db as any)[name];
    }
    globalThis.setTimeout = originalTimer;
    globalThis.fetch = originalFetch;
    Pool.prototype.request = originalRequest;
  } };
}

test("deal-score offline: public VIN read defaults off and enabled comparison remains readonly", async () => {
  const previous = process.env.DEAL_SCORE_ENABLED;
  const boundary = installBoundaries();
  const handler = createPersistedVehiclePageHandler();
  const response: any = { type() { return this; }, send() {} };
  try {
    delete process.env.DEAL_SCORE_ENABLED;
    await handler({ params: { vin: rows[0].vin } } as any, response);
    assert.equal(boundary.counters.comparisons, 0);
    assert.equal(boundary.counters.reads, 1); // Existing target lookup only.
    process.env.DEAL_SCORE_ENABLED = "true";
    await handler({ params: { vin: rows[0].vin } } as any, response);
    assert.equal(boundary.counters.comparisons, 1);
    assert.equal(boundary.counters.writes, 0);
    assert.equal(boundary.counters.schedules, 0);
    assert.equal(boundary.counters.upstream, 0);
  } finally {
    boundary.restore();
    if (previous === undefined) delete process.env.DEAL_SCORE_ENABLED;
    else process.env.DEAL_SCORE_ENABLED = previous;
  }
});

function read(port: number, path: string, method: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, method, agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

test("real sitemap, directory, Phase 2/3A/3B and VIN GET/HEAD routes never write or schedule IndexNow", async () => {
  const app = express();
  app.use(seoRouter);
  app.get("/vehicle/:vin", createPersistedVehiclePageHandler());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const boundary = installBoundaries();
  try {
    let familyPage = "";
    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/sitemap.xml", "/sitemap-static.xml", "/sitemap-vehicles/1.xml", "/cars",
        "/cars/bmw/5-series", "/cars/bmw/m550i", "/cars/bmw/m550i/2024",
        "/vehicle/1GYTEDKL5SU107838",
      ]) {
        const result = await read(port, path, method);
        assert.equal(result.status, 200, `${method} ${path}`);
        if (method === "HEAD") assert.equal(result.body, "");
        if (method === "GET" && path === "/cars/bmw/5-series") familyPage = result.body;
      }
    }
    assert.match(familyPage, /2024 BMW 5 Series M550i/);
    assert.match(familyPage, /Price: \$40,000/);
    assert.match(familyPage, /Mileage: 10,000 miles/);
    assert.match(familyPage, /Fixture &lt;Motors&gt;, Portland &amp; West, &lt;OR&gt;/);
    assert.match(familyPage, /href="https:\/\/www\.autonegotiating\.com\/vehicle\/1GYTEDKL5SU107838"/);
    assert.match(familyPage, /Mileage: 0 miles/);
    assert.match(familyPage, /Price: \$35,000/);
    assert.ok(familyPage.includes(
      '<a href="https://www.autonegotiating.com/vehicle/1GYTEDKL5SU107839">2021 BMW 5 Series</a></li>',
    ), "missing optional fields are omitted rather than fabricated");
    assert.equal((familyPage.match(/indexed inventory/g) || []).length, 1,
      "inventory disclosure appears once at page level, not on each card");
    assert.ok(boundary.selectedColumns.some((columns) =>
      ["vin", "year", "make", "model", "trim", "price", "mileage",
        "dealer_name", "dealer_city", "dealer_state"].every((name) => columns.includes(name))),
      "Phase 2 SELECT projects the persisted facts; fixtures must not mask missing production columns");
    assert.ok(boundary.counters.reads > 0);
    assert.equal(boundary.counters.writes, 0);
    assert.equal(boundary.counters.schedules, 0);
    assert.equal(boundary.counters.upstream, 0);
  } finally {
    boundary.restore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("successful upstream ingestion still performs stale maintenance and queues genuine lifecycle changes", async () => {
  const boundary = installBoundaries(true);
  try {
    indexInventoryListings([{
      vin: rows[1].vin, year: 2024, make: "BMW", model: "5 Series", trim: "M550i",
      price: 41_000, mileage: 10_000,
    }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(boundary.counters.maintenance, 1);
    assert.equal(boundary.counters.writes, 2, "one stale deactivation plus one upstream upsert");
    assert.ok(boundary.counters.schedules > 0, "genuine changes still enqueue IndexNow");
    assert.equal(boundary.counters.upstream, 0, "tests do not submit notifications or search Auto.dev");
  } finally {
    boundary.restore();
  }
});