import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { cli, parseArguments, run, validateFutureConfiguration } from "./deal-score-pg-validation.mjs";
import { auditSourceGraph, installOfflineGuards, SOURCE_IMPORTS } from "./lib/deal-score-offline.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../artifacts/api-server/package.json", import.meta.url));
const now = Date.UTC(2026, 9, 28);
function validClaims() {
  return {
    schemaVersion: 1, environment: "non-production", access: "read-only",
    authorization: { reference: "approval-required", expiresAt: "2099-01-01T00:00:00Z" },
    endpoint: {
      host: "approved.example.invalid", port: 5432, database: "approved_snapshot",
      role: "snapshot_reader", tlsServerName: "approved.example.invalid",
      certificateSha256: "a".repeat(64), allowedAddresses: ["192.0.2.10"],
    },
    snapshotReference: "operator-supplied", credentialReference: "not-a-credential",
    isolation: { operatorConfirmedNonProduction: true, productionCredentialsExcluded: true,
      networkRestrictedToApprovedInstance: true },
  };
}

test("only explicit offline mode is accepted; no phase or mixed mode can advance", () => {
  assert.deepEqual(parseArguments(["--offline"]), {});
  for (const phase of ["identity", "correctness", "performance", "search-impact"]) {
    assert.throws(() => parseArguments(["--phase", phase]), /OFFLINE_ONLY/);
    assert.throws(() => parseArguments(["--offline", "--phase", phase]), /OFFLINE_ONLY/);
    assert.throws(() => parseArguments(["--phase", phase, "--config", "unused"]), /OFFLINE_ONLY/);
  }
  for (const args of [[], ["--offline", "--execute"], ["--offline", "--config"]]) {
    assert.throws(() => parseArguments(args), /OFFLINE_ONLY/);
  }
});

test("future nonproduction claims can validate shape but never authorize access", () => {
  const result = validateFutureConfiguration(validClaims(), now);
  assert.equal(result.configurationShapeValid, true);
  assert.equal(result.operatorClaimsNotIndependentlyVerified, true);
  assert.equal(result.databaseExecutionAuthorized, false);
});

test("a test hostname alone, missing evidence, production or expired approval are rejected", () => {
  assert.throws(() => validateFutureConfiguration({ host: "test.example.invalid" }, now), /CONFIG_REJECTED/);
  const changes = [
    (c) => { c.environment = "production"; },
    (c) => { c.access = "read-write"; },
    (c) => { c.authorization.expiresAt = "2020-01-01T00:00:00Z"; },
    (c) => { c.isolation.operatorConfirmedNonProduction = false; },
    (c) => { c.isolation.productionCredentialsExcluded = false; },
    (c) => { c.isolation.networkRestrictedToApprovedInstance = false; },
    (c) => { c.endpoint.allowedAddresses = []; },
    (c) => { c.endpoint.allowedAddresses = ["a-hostname"]; },
    (c) => { delete c.endpoint.certificateSha256; },
    (c) => { delete c.credentialReference; },
    (c) => { c.endpoint.host = "postgres://user:secret@example.invalid"; },
    (c) => { c.password = "SENTINEL-CREDENTIAL-MUST-NOT-APPEAR"; },
  ];
  for (const mutate of changes) {
    const config = validClaims(); mutate(config);
    assert.throws(() => validateFutureConfiguration(config, now), /CONFIG_REJECTED/);
  }
});

test("source graph rejects startup, integration, dynamic and require imports before evaluation", () => {
  const ts = require("typescript");
  const sources = Object.fromEntries(Object.keys(SOURCE_IMPORTS).map((file) =>
    [file, readFileSync(new URL(`../${file}`, import.meta.url), "utf8")]));
  assert.equal(auditSourceGraph(ts, sources).length, 6);
  const file = "artifacts/api-server/src/lib/deal-score-query.ts";
  for (const addition of [
    'import "../../index";', 'import "../../app";', 'import "stripe-replit-sync";',
    'import("./unexpected");', 'require("node:net");', 'export * from "../routes";',
  ]) {
    assert.throws(() => auditSourceGraph(ts, { ...sources, [file]: `${sources[file]}\n${addition}` }),
      /SOURCE_GRAPH_REJECTED/);
  }
});

test("transport and listener guards fail before opening a socket", () => {
  const guards = installOfflineGuards();
  try {
    assert.throws(() => new net.Socket().connect(5432, "192.0.2.10"), /OFFLINE_OPERATION_BLOCKED/);
    assert.throws(() => new net.Server().listen(0), /OFFLINE_OPERATION_BLOCKED/);
    assert.equal(guards.counters.networkAttempts, 1);
    assert.equal(guards.counters.listenerAttempts, 1);
  } finally { guards.restore(); }
});

test("refusal output never echoes arguments, credential-shaped data or file contents", async () => {
  let output = "";
  const sentinel = "postgres://user:SENTINEL-CREDENTIAL@example.invalid/db";
  assert.equal(await cli(["--phase", "identity", "--config", sentinel],
    (text) => { output += text; }), 1);
  assert.doesNotMatch(output, /SENTINEL|postgres:|user/);
  assert.equal(JSON.parse(output).databaseExecutionAuthorized, false);
  output = "";
  assert.equal(await cli(["--offline", "--config", sentinel],
    (text) => { output += text; }), 1);
  assert.doesNotMatch(output, /SENTINEL|postgres:|user/);
  assert.equal(JSON.parse(output).code, "CONFIG_REJECTED");
});

test("real source compiles offline with stubbed database, no SQL, no ambient flags or credentials", async () => {
  // No real environment values are read or changed by this check.
  const report = await run(["--offline"]);
  assert.equal(report.databaseModuleExecuted, false);
  assert.equal(report.credentialsRead, false);
  assert.equal(report.databasePhasesAvailable, false);
  assert.equal(report.normalApplicationFlagChanged, false);
  assert.equal(report.sqlExecutionAttempts, 0);
  assert.equal(report.networkAttempts, 0);
  assert.equal(report.listenerAttempts, 0);
  assert.equal(report.processAttempts, 0);
  assert.equal(report.futureConfiguration.databaseExecutionAuthorized, false);
  assert.deepEqual(report.checks.boundaryResults.map((r) => r.distinctComparables), [4, 5, 500, 501]);
  assert.match(report.sourceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(report.graph.find((edge) => edge.file === "lib/db/src/index.ts").evaluated, false);
});
