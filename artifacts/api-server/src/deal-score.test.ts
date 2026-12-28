import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";
import { db, type ActiveInventory } from "@workspace/db";
import {
  dealCriteria, dealLabel, evaluateDealScore, quantile, scoreRelativePrice,
  type DealObservation,
} from "./lib/deal-score";
import { lookupDealScore, dealComparisonQuery, dealColumns } from "./lib/deal-score-query";
import { isDealScoreEnabled } from "./lib/deal-score-config";
import { renderDealScore } from "./lib/deal-score-view";
import { createPersistedVehiclePageHandler } from "./lib/persisted-vehicle-page";
import { INVENTORY_FRESHNESS_DAYS } from "./lib/inventory-qualification";

const now = Date.UTC(2026, 9, 20, 12);
const DAY = 86_400_000;
const target: DealObservation = {
  vin: "11111111111111111", make: "BMW", model: "5 Series", trim: "540i xDrive",
  year: 2024, condition: "used", price: 10_000, mileage: 20_000,
  active: true, lastSeen: new Date(now - DAY),
};
const peers = (count = 5): DealObservation[] => Array.from({ length: count }, (_, index) => ({
  ...target, vin: String(index + 2).padStart(17, "0"),
}));
const evaluate = (rows = peers(), vehicle = target) => evaluateDealScore(vehicle, rows, now);
function scored(result: ReturnType<typeof evaluate>) {
  if (result.status !== "scored") throw new Error(result.reason);
  return result;
}

test("median, interpolation, relative percentage and explanatory labels", () => {
  assert.equal(quantile([1, 2, 4, 9], 0.5), 3);
  assert.equal(quantile([1, 2, 3], 0.5), 2);
  assert.throws(() => quantile([], 0.5));
  const result = scored(evaluate(peers(), { ...target, price: 9_000 }));
  assert.equal(result.medianPrice, 10_000);
  assert.equal(result.priceDifferencePercent, -10);
  assert.equal(result.score, 70);
  assert.equal(result.label, "Below comparable median");
});
test("formula thresholds, adjacent values, clamps and label boundaries", () => {
  for (const [percent, score] of [[-20, 90], [-10, 70], [-5, 60], [0, 50], [5, 40], [10, 30], [20, 10]]) {
    assert.equal(scoreRelativePrice(percent), score);
    for (const value of [percent - 0.26, percent + 0.26]) {
      assert.equal(scoreRelativePrice(value), Math.round(Math.max(10, Math.min(90, 50 - 2 * value))));
    }
  }
  assert.equal(scoreRelativePrice(-100), 90);
  assert.equal(scoreRelativePrice(100), 10);
  assert.throws(() => scoreRelativePrice(NaN));
  for (const [score, label] of [[34, "Above comparable median"], [35, "Above comparable median"],
    [36, "Near comparable median"], [64, "Near comparable median"],
    [65, "Below comparable median"], [66, "Below comparable median"]] as const) {
    assert.equal(dealLabel(score), label);
  }
});
test("invalid/missing/nonpositive prices never become a score or comparison", () => {
  for (const price of [null, undefined, 0, -1, NaN, Infinity, "10000"]) {
    assert.equal(evaluate(peers(), { ...target, price } as DealObservation).status, "insufficient_data");
    const result = evaluate([...peers(4), { ...peers(5)[4], price } as DealObservation]);
    assert.equal(result.status, "insufficient_data");
    assert.equal(result.comparableCount, 4);
  }
});
test("four versus five VINs; target exclusion and duplicate elimination", () => {
  assert.equal(evaluate(peers(4)).status, "insufficient_data");
  assert.equal(scored(evaluate()).comparableCount, 5);
  const result = evaluate([...peers(4), target, ...peers(4)]);
  assert.equal(result.status, "insufficient_data");
  assert.equal(result.comparableCount, 4);
  const duplicated = [...peers(), { ...peers()[0], price: 9_900, lastSeen: new Date(now - 2 * DAY) }];
  assert.deepEqual(evaluate(duplicated), evaluate([...duplicated].reverse()));
});
test("strict make/model/trim/year/condition, active, VIN and freshness rules", () => {
  const mismatches = [
    { make: "Audi" }, { model: "3 Series" }, { trim: "M550i xDrive" },
    { year: 2023 }, { condition: "new" }, { active: false }, { vin: "INVALID" },
    { lastSeen: new Date(now - INVENTORY_FRESHNESS_DAYS * DAY - 1) },
    { lastSeen: new Date(now + 1) }, { lastSeen: new Date(NaN) },
  ];
  for (const mismatch of mismatches) {
    const result = evaluate([...peers(4), { ...peers()[4], ...mismatch }]);
    assert.equal(result.status, "insufficient_data", JSON.stringify(mismatch));
    assert.equal(result.comparableCount, 4);
  }
  assert.equal(scored(evaluate(peers().map((row) => ({
    ...row, make: " bMw ", model: " 5 series ", trim: "540I XDRIVE ",
    lastSeen: new Date(now - INVENTORY_FRESHNESS_DAYS * DAY),
  })))).comparableCount, 5);
  for (const invalid of [{ trim: null }, { trim: "unknown" }, { year: null }, { condition: null }, { active: false }]) {
    assert.equal(evaluate(peers(), { ...target, ...invalid }).status, "insufficient_data");
  }
});
test("mileage bands, zero, missing/invalid mileage and no year broadening", () => {
  assert.deepEqual([dealCriteria(target, now)?.mileageMin, dealCriteria(target, now)?.mileageMax], [15_000, 25_000]);
  for (const mileage of [null, -1, NaN, Infinity]) {
    assert.equal(evaluate(peers(), { ...target, mileage }).status, "insufficient_data");
    assert.equal(evaluate([...peers(4), { ...peers()[4], mileage }]).comparableCount, 4);
  }
  for (const mileage of [15_000, 25_000]) {
    assert.equal(evaluate([...peers(4), { ...peers()[4], mileage }]).status, "scored");
  }
  for (const mileage of [14_999, 25_001]) {
    assert.equal(evaluate([...peers(4), { ...peers()[4], mileage }]).comparableCount, 4);
  }
  assert.equal(evaluate(peers().map((row) => ({ ...row, mileage: 0 })), { ...target, mileage: 0 }).status, "scored");
  assert.equal(evaluate(peers().map((row) => ({ ...row, year: 2023 }))).status, "insufficient_data");
});
test("median resists isolated outliers; dispersed/oversized groups and huge gaps fail closed", () => {
  const prices = [9_900, 10_000, 10_100, 10_200, 100_000];
  assert.equal(scored(evaluate(peers().map((row, i) => ({ ...row, price: prices[i] })))).medianPrice, 10_100);
  assert.equal(evaluate(peers().map((row, i) => ({ ...row, price: [5_000, 6_000, 10_000, 14_000, 15_000][i] }))).status, "insufficient_data");
  assert.equal(evaluate(peers(501)).status, "insufficient_data");
  assert.equal(evaluate(peers(), { ...target, price: 4_999 }).status, "insufficient_data");
  assert.equal(evaluate(peers(), { ...target, price: 15_001 }).status, "insufficient_data");
  assert.equal(evaluate(peers(), { ...target, price: 5_000 }).status, "scored");
});
test("confidence: small samples low, ten recent matches moderate, older observations low; never high", () => {
  assert.equal(scored(evaluate()).confidence, "Low");
  assert.equal(scored(evaluate(peers(9))).confidence, "Low");
  assert.equal(scored(evaluate(peers(10))).confidence, "Moderate");
  assert.equal(scored(evaluate(peers(10).map((row) => ({ ...row, lastSeen: new Date(now - 7 * DAY) })))).confidence, "Moderate");
  assert.equal(scored(evaluate(peers(10).map((row) => ({ ...row, lastSeen: new Date(now - 7 * DAY - 1) })))).confidence, "Low");
  assert.equal(scored(evaluate(peers(10).map((row) => ({ ...row, lastSeen: new Date(now - 8 * DAY) })))).confidence, "Low");
  assert.equal(scored(evaluate(peers(10), { ...target, lastSeen: new Date(now - 8 * DAY) })).confidence, "Low");
});
test("dispersion, sample cap, percentage and 20-percent mileage boundary policies are inclusive", () => {
  const boundary = [8_750, 8_750, 10_000, 11_250, 11_250];
  assert.equal(evaluate(peers().map((row, index) => ({ ...row, price: boundary[index] }))).status, "scored");
  boundary[3] = boundary[4] = 11_251;
  assert.equal(evaluate(peers().map((row, index) => ({ ...row, price: boundary[index] }))).status, "insufficient_data");
  assert.equal(evaluate(peers(500)).status, "scored");
  assert.equal(evaluate(peers(), { ...target, price: 15_000 }).status, "scored");
  const highMileage = { ...target, mileage: 100_000 };
  assert.deepEqual([dealCriteria(highMileage, now)?.mileageMin, dealCriteria(highMileage, now)?.mileageMax], [80_000, 120_000]);
});
test("deterministic, immutable inputs and insufficient-data/escaping presentation", () => {
  const rows = peers();
  const before = JSON.stringify([target, rows]);
  assert.deepEqual(evaluate(rows), evaluate([...rows].reverse()));
  assert.equal(JSON.stringify([target, rows]), before);
  const html = renderDealScore(evaluate(peers(4)));
  assert.match(html, /Not enough market data/);
  assert.match(html, /4 qualified/);
  assert.doesNotMatch(html, /0.*\/ 100/);
  const eligible = renderDealScore(evaluate());
  assert.match(eligible, /50<span> \/ 100/);
  assert.match(eligible, /not transaction prices/);
  const hostile = { ...target, trim: '<script>alert("x")</script>' };
  const escaped = renderDealScore(evaluate(peers().map((row) => ({ ...row, trim: hostile.trim })), hostile));
  assert.doesNotMatch(escaped, /<script>/);
  assert.match(escaped, /&lt;script&gt;/);
});

async function withScoring<T>(enabled: boolean, run: () => Promise<T>): Promise<T> {
  const previous = process.env.DEAL_SCORE_ENABLED;
  if (enabled) process.env.DEAL_SCORE_ENABLED = "true";
  else delete process.env.DEAL_SCORE_ENABLED;
  try { return await run(); }
  finally {
    if (previous === undefined) delete process.env.DEAL_SCORE_ENABLED;
    else process.env.DEAL_SCORE_ENABLED = previous;
  }
}

test("flag defaults off and accepts only the exact true value", () => {
  for (const value of [undefined, "", "false", "TRUE", "1", " true ", "invalid"]) {
    assert.equal(isDealScoreEnabled({ DEAL_SCORE_ENABLED: value }), false);
  }
  assert.equal(isDealScoreEnabled({ DEAL_SCORE_ENABLED: "true" }), true);
});

test("compiled PostgreSQL query excludes target case-insensitively and limits distinct VINs", () => {
  const vehicle = { ...target, vin: "a".padEnd(17, "1") };
  const query = dealComparisonQuery(db, vehicle, now).toSQL();
  assert.match(query.sql, /^select distinct on \(upper\("active_inventory"\."vin"\) collate "C"\)/);
  assert.match(query.sql, /upper\("active_inventory"\."vin"\) collate "C" <> \$\d+/);
  assert.ok(query.params.includes(vehicle.vin.toUpperCase()));
  assert.match(query.sql, /order by upper\("active_inventory"\."vin"\) collate "C", "active_inventory"\."last_seen" desc, "active_inventory"\."price" asc, "active_inventory"\."mileage" asc, "active_inventory"\."vin" collate "C" limit \$\d+$/);
  assert.equal(query.params.at(-1), 501);
  assert.equal((query.sql.match(/\blimit\b/g) || []).length, 1);
  assert.doesNotMatch(query.sql, /\boffset\b/);
  const where = query.sql.split(" where ")[1].split(" order by ")[0];
  assert.match(where, /"active_inventory"\."active" = \$\d+/);
  assert.match(where, /"active_inventory"\."last_seen" >= \$\d+/);
  assert.match(where, /"active_inventory"\."last_seen" <= \$\d+/);
  assert.match(where, /"active_inventory"\."vin" ~\* '\^\[A-HJ-NPR-Z0-9\]\{17\}\$'/);
  for (const field of ["make", "model"]) {
    assert.ok(where.includes(`length(trim("active_inventory"."${field}")) > 0`));
  }
  for (const field of ["make", "model", "trim", "condition"]) {
    assert.match(where, new RegExp(`lower\\(trim\\("active_inventory"\\."${field}"\\)\\) = \\$\\d+`));
  }
  assert.match(where, /"active_inventory"\."year" = \$\d+/);
  assert.match(where, /"active_inventory"\."price" > \$\d+/);
  assert.match(where, /"active_inventory"\."mileage" >= \$\d+/);
  assert.match(where, /"active_inventory"\."mileage" <= \$\d+/);
  for (const value of ["bmw", "5 series", "540i xdrive", "used", 2024, 0, 15_000, 25_000]) {
    assert.ok(query.params.includes(value));
  }
  for (const field of ["active", "last_seen", "make", "model", "trim", "condition", "year", "price", "mileage"]) {
    assert.ok(query.sql.includes(`"active_inventory"."${field}"`));
  }
  assert.ok(query.params.includes(new Date(now).toISOString()));
  assert.ok(query.params.includes(new Date(now - INVENTORY_FRESHNESS_DAYS * DAY).toISOString()));
  assert.deepEqual(Object.keys(dealColumns).sort(), Object.keys(target).sort());
});

test("case variants preserve evaluator representatives and distinct 4/5/500/501 boundaries", () => {
  const alphaTarget = { ...target, vin: "A".padEnd(17, "1") };
  assert.equal(evaluateDealScore(alphaTarget, [...peers(4), alphaTarget,
    { ...alphaTarget, vin: alphaTarget.vin.toLowerCase() }], now).comparableCount, 4);
  const peer = { ...target, vin: "B".padEnd(17, "1") };
  const conflicts = [
    peer, // Most recent, then lower price, then lower mileage.
    { ...peer, vin: peer.vin.toLowerCase(), lastSeen: new Date(now - 2 * DAY), price: 1 },
    { ...peer, vin: peer.vin.toLowerCase(), price: 11_000 },
    { ...peer, vin: peer.vin.toLowerCase(), mileage: 21_000 },
  ];
  const anchors = peers(4).map((row, i) => ({ ...row, price: [9_500, 9_800, 10_200, 10_500][i] }));
  const expected = evaluate([...anchors, peer]);
  assert.equal(scored(expected).medianPrice, 10_000);
  assert.deepEqual(evaluate([...anchors, ...conflicts]), expected);
  assert.deepEqual(evaluate([...anchors, ...conflicts].reverse()), expected);
  for (const count of [4, 5, 500, 501]) {
    const rows = peers(count).map((row, i) => ({ ...row, vin: `B${String(i).padStart(16, "0")}` }));
    const duplicated = rows.flatMap((row) => [row, { ...row, vin: row.vin.toLowerCase() }]);
    const result = evaluate(duplicated);
    assert.equal(result.comparableCount, count);
    assert.equal(result.status, count === 4 || count === 501 ? "insufficient_data" : "scored");
    assert.deepEqual(result, evaluate([...duplicated].reverse()));
  }
  // These are evaluator fixtures + SQL compilation assertions, NOT PostgreSQL execution.
});

test("disabled direct lookups never create transactions or consume admission slots", async () => {
  const originalTx = Object.getOwnPropertyDescriptor(db, "transaction");
  let calls = 0;
  Object.defineProperty(db, "transaction", { configurable: true, value: () => {
    calls++; throw new Error("Disabled scoring must not acquire a connection");
  } });
  try {
    await withScoring(false, async () => {
      for (let i = 0; i < 8; i++) {
        const result = await lookupDealScore(target, now);
        assert.equal(result.status, "insufficient_data");
        assert.equal(result.score, null);
        assert.equal(result.comparableCount, null);
      }
      assert.equal(calls, 0);
      assert.equal((await lookupDealScore({ ...target, price: null }, now)).score, null);
    });
  } finally {
    if (originalTx) Object.defineProperty(db, "transaction", originalTx);
    else delete (db as any).transaction;
  }
});

test("enabled bounded query uses readonly transaction and timeout; handler runs without a listener", async () => {
  const originalTx = Object.getOwnPropertyDescriptor(db, "transaction");
  let settings = 0, selects = 0;
  let fixtureRows = peers();
  Object.defineProperty(db, "transaction", { configurable: true, value: async (callback: any, options: any) => {
    assert.deepEqual(options, { accessMode: "read only" });
    return callback({
      execute: async (statement: any) => {
        assert.equal(new PgDialect().sqlToQuery(statement).sql, "set local statement_timeout = '2000ms'");
        settings++;
      },
      selectDistinctOn: (...args: Parameters<typeof db.selectDistinctOn>) => {
        selects++;
        const builder = db.selectDistinctOn(...args);
        // Compile actual SQL; resolve only explicitly supplied synthetic rows.
        return { from: (table: any) => {
          const from = builder.from(table);
          return { where: (predicate: any) => {
            const where = from.where(predicate);
            return { orderBy: (...ordering: any[]) => ({
              limit: async (limit: number) => {
                const query = where.orderBy(...ordering).limit(limit).toSQL();
                assert.match(query.sql, /^select distinct on/);
                assert.equal(limit, 501);
                return fixtureRows;
              },
            }) };
          } };
        } };
      },
    });
  } });
  try {
    await withScoring(true, async () => {
      assert.equal(scored(await lookupDealScore(target, now)).comparableCount, 5);
      let html = "";
      const handler = createPersistedVehiclePageHandler(async () => target as ActiveInventory,
        (record) => lookupDealScore(record, now));
      await handler({ params: { vin: target.vin } } as any,
        { type() { return this; }, send(value: string) { html = value; } } as any);
      assert.match(html, /50<span> \/ 100/);
      assert.match(html, /5 vehicles/);
      assert.equal(settings, 2);
      assert.equal(selects, 2);
      for (const count of [500, 501]) {
        fixtureRows = peers(count);
        const result = await lookupDealScore(target, now);
        assert.equal(result.comparableCount, count);
        assert.equal(result.status, count === 500 ? "scored" : "insufficient_data");
        if (result.status === "insufficient_data") {
          assert.equal(result.score, null);
          assert.equal(result.countIsLowerBound, true);
        }
      }
    });
  } finally {
    if (originalTx) Object.defineProperty(db, "transaction", originalTx);
    else delete (db as any).transaction;
  }
});
test("score query failures are explicit insufficient data, not page failures or fake scores", async () => {
  const handler = createPersistedVehiclePageHandler(async () => target as ActiveInventory,
    async () => { throw new Error("fixture database timeout"); });
  let html = "";
  const response: any = { type() { return this; }, send(value: string) { html = value; } };
  await withScoring(true, () => handler({ params: { vin: target.vin }, log: { warn() {} } } as any, response));
  assert.match(html, /Not enough market data/);
  assert.match(html, /temporarily unavailable/);
  assert.doesNotMatch(html, /0.*\/ 100/);
});
test("concurrency cap fails closed and releases slots; invalid targets do not query", async () => {
  const original = Object.getOwnPropertyDescriptor(db, "transaction");
  const releases: Array<(rows: DealObservation[]) => void> = [];
  Object.defineProperty(db, "transaction", { configurable: true, value: () =>
    new Promise<DealObservation[]>((resolve) => releases.push(resolve)) });
  try {
    await withScoring(true, async () => {
      const requests = Array.from({ length: 4 }, () => lookupDealScore(target, now));
      const busy = await lookupDealScore(target, now);
      assert.equal(busy.status, "insufficient_data");
      assert.equal(releases.length, 4);
      assert.equal((await lookupDealScore({ ...target, price: null }, now)).status, "insufficient_data");
      assert.equal(releases.length, 4);
      releases.forEach((release) => release(peers()));
      await Promise.all(requests);
      const recovered = lookupDealScore(target, now);
      releases[4](peers());
      assert.equal((await recovered).status, "scored");
    });
  } finally {
    if (original) Object.defineProperty(db, "transaction", original);
    else delete (db as any).transaction;
  }
});
test("score runtime has no ingestion, IndexNow, upstream client, background work or write dependency", () => {
  for (const file of ["deal-score.ts", "deal-score-query.ts", "deal-score-view.ts", "deal-score-config.ts"]) {
    const source = readFileSync(`src/lib/${file}`, "utf8");
    assert.doesNotMatch(source, /autodev|indexnow|inventory-index|setTimeout|setInterval|\.insert\(|\.update\(|\.delete\(|fetch\(/i);
  }
});
