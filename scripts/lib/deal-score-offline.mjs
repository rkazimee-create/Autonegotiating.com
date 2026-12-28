import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import vm from "node:vm";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import dgram from "node:dgram";
import childProcess from "node:child_process";
import workers from "node:worker_threads";

export class SafetyError extends Error {
  constructor(code) { super(code); this.code = code; }
}

const prefix = "artifacts/api-server/src/lib/";
export const SOURCE_IMPORTS = Object.freeze({
  [`${prefix}deal-score-query.ts`]: ["drizzle-orm", "@workspace/db", "./deal-score-config", "./inventory-qualification", "./deal-score"],
  [`${prefix}deal-score.ts`]: ["./inventory-qualification"],
  [`${prefix}deal-score-config.ts`]: [],
  [`${prefix}inventory-qualification.ts`]: ["drizzle-orm", "@workspace/db"],
  "lib/db/src/schema/index.ts": ["drizzle-orm/pg-core"],
  // Inspected, NEVER evaluated: its pool would consume ambient DATABASE_URL.
  "lib/db/src/index.ts": ["drizzle-orm/node-postgres", "pg", "./schema"],
});

/** Deny transports, listeners and process/worker creation before loading tools. */
export function installOfflineGuards() {
  const counters = { networkAttempts: 0, listenerAttempts: 0, processAttempts: 0 };
  const restores = [];
  function replace(object, name, counter) {
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (!descriptor || typeof object[name] !== "function") return;
    Object.defineProperty(object, name, { ...descriptor, value: function () {
      counters[counter]++;
      throw new SafetyError("OFFLINE_OPERATION_BLOCKED");
    } });
    restores.push(() => Object.defineProperty(object, name, descriptor));
  }
  replace(net.Socket.prototype, "connect", "networkAttempts");
  replace(net.Server.prototype, "listen", "listenerAttempts");
  for (const [object, names] of [
    [tls, ["connect"]], [http, ["request", "get"]], [https, ["request", "get"]],
    [dns, ["lookup", "resolve", "resolve4", "resolve6", "reverse"]],
    [dns.promises, ["lookup", "resolve", "resolve4", "resolve6", "reverse"]],
    [dgram, ["createSocket"]], [globalThis, ["fetch"]],
  ]) for (const name of names) replace(object, name, "networkAttempts");
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    replace(childProcess, name, "processAttempts");
  }
  replace(workers, "Worker", "processAttempts");
  syncBuiltinESMExports();
  return { counters, restore() {
    restores.reverse().forEach((restore) => restore());
    syncBuiltinESMExports();
  } };
}

/** Parse imports without evaluating any source; reject unreviewed graph changes. */
export function auditSourceGraph(ts, sources) {
  const edges = [];
  for (const [file, expected] of Object.entries(SOURCE_IMPORTS)) {
    if (typeof sources[file] !== "string") throw new SafetyError("SOURCE_GRAPH_REJECTED");
    const ast = ts.createSourceFile(file, sources[file], ts.ScriptTarget.Latest, true);
    if (ast.parseDiagnostics.length) throw new SafetyError("SOURCE_GRAPH_REJECTED");
    const found = new Set();
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) {
          if (!ts.isStringLiteral(node.moduleSpecifier)) throw new SafetyError("SOURCE_GRAPH_REJECTED");
          found.add(node.moduleSpecifier.text);
        }
      }
      if (ts.isImportEqualsDeclaration(node) ||
          (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")))) {
        throw new SafetyError("SOURCE_GRAPH_REJECTED");
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    if (JSON.stringify([...found].sort()) !== JSON.stringify([...expected].sort())) {
      throw new SafetyError("SOURCE_GRAPH_REJECTED");
    }
    edges.push({ file, imports: [...found], evaluated: file !== "lib/db/src/index.ts" });
  }
  return edges;
}

export async function assessOffline(root) {
  const guards = installOfflineGuards();
  try {
    const require = createRequire(path.join(root, "artifacts/api-server/package.json"));
    const ts = require("typescript");
    const sources = Object.fromEntries(Object.keys(SOURCE_IMPORTS).map((file) =>
      [file, readFileSync(path.join(root, file), "utf8")]));
    const graph = auditSourceGraph(ts, sources);
    const fingerprint = createHash("sha256").update(Object.keys(sources).sort()
      .map((file) => `${file}\0${sources[file]}\0`).join("")).digest("hex");

    // pg-proxy uses a callback, not node-postgres, a URL or a real connection.
    const orm = require("drizzle-orm");
    const core = require("drizzle-orm/pg-core");
    const { drizzle } = require("drizzle-orm/pg-proxy");
    let sqlAttempts = 0;
    const denySql = () => { sqlAttempts++; throw new SafetyError("SQL_EXECUTION_BLOCKED"); };
    const compilerDb = drizzle(denySql);
    const db = new Proxy(compilerDb, { get(object, key) {
      if (key === "selectDistinctOn") return object.selectDistinctOn.bind(object);
      return denySql;
    } });
    const context = vm.createContext({
      process: Object.freeze({ env: Object.freeze({}) }),
      console: Object.freeze({ log: denySql, warn: denySql, error: denySql }),
    }, { codeGeneration: { strings: false, wasm: false } });
    const cache = new Map();
    function load(file) {
      if (file === "lib/db/src/index.ts" || !Object.hasOwn(sources, file)) {
        throw new SafetyError("RUNTIME_IMPORT_REJECTED");
      }
      if (cache.has(file)) return cache.get(file);
      const exports = {};
      cache.set(file, exports);
      const compiled = ts.transpileModule(sources[file], {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText;
      const localRequire = (specifier) => {
        if (!SOURCE_IMPORTS[file].includes(specifier)) throw new SafetyError("RUNTIME_IMPORT_REJECTED");
        if (specifier === "drizzle-orm") return orm;
        if (specifier === "drizzle-orm/pg-core") return core;
        if (specifier === "@workspace/db") {
          return { db, activeInventory: load("lib/db/src/schema/index.ts").activeInventory };
        }
        if (!specifier.startsWith(".")) throw new SafetyError("RUNTIME_IMPORT_REJECTED");
        return load(path.posix.normalize(path.posix.join(path.posix.dirname(file), `${specifier}.ts`)));
      };
      const module = { exports };
      new vm.Script(`(function(require,module,exports){"use strict";\n${compiled}\n})`,
        { filename: file }).runInContext(context)(localRequire, module, exports);
      cache.set(file, module.exports);
      return module.exports;
    }
    const query = load(`${prefix}deal-score-query.ts`);
    const engine = load(`${prefix}deal-score.ts`);
    const flag = load(`${prefix}deal-score-config.ts`);
    const fixture = new vm.Script(`({
      now: Date.UTC(2026,9,20,12),
      target: { vin:"A".padEnd(17,"1"), make:"BMW", model:"5 Series",
        trim:"540i xDrive", year:2024, condition:"used", price:10000, mileage:20000,
        active:true, lastSeen:new Date(Date.UTC(2026,9,19,12)) }
    })`).runInContext(context);
    const { now, target } = fixture;
    assert.equal(target.vin.length, 17);
    const compiled = query.dealComparisonQuery(db, target, now).toSQL();
    assert.match(compiled.sql, /^select distinct on \(upper\(/);
    assert.match(compiled.sql, /collate "C" <> \$\d+/);
    assert.match(compiled.sql, /"last_seen" desc.*"price" asc.*"mileage" asc/);
    assert.equal(compiled.params.at(-1), 501);
    assert.equal(flag.isDealScoreEnabled(), false);
    assert.equal((await query.lookupDealScore(target, now)).score, null);
    const boundaryResults = [];
    for (const count of [4, 5, 500, 501]) {
      const peers = Array.from({ length: count }, (_, i) =>
        ({ ...target, vin: `B${String(i).padStart(16, "0")}` }));
      const rows = [target, { ...target, vin: target.vin.toLowerCase() },
        ...peers.flatMap((row) => [row, { ...row, vin: row.vin.toLowerCase() }])];
      const result = engine.evaluateDealScore(target, rows, now);
      assert.equal(result.comparableCount, count);
      assert.equal(result.status, count === 4 || count === 501 ? "insufficient_data" : "scored");
      boundaryResults.push({ distinctComparables: count, status: result.status });
    }
    assert.equal(sqlAttempts, 0);
    assert.ok(Object.values(guards.counters).every((count) => count === 0));
    return {
      stage: "offline-only", sourceFingerprint: fingerprint, graph,
      databaseModuleExecuted: false, credentialsRead: false,
      databasePhasesAvailable: false, normalApplicationFlagChanged: false,
      checks: { sqlCompiledNotExecuted: true, defaultOffNoSql: true, boundaryResults },
      sqlExecutionAttempts: sqlAttempts, ...guards.counters,
      limitations: ["No PostgreSQL execution or identity verification",
        "No performance or real-inventory coverage evidence",
        "VM and guards are defense in depth for reviewed source, not a hostile-code sandbox"],
    };
  } finally {
    guards.restore();
  }
}
