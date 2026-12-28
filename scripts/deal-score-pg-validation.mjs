import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import net from "node:net";
import { assessOffline, SafetyError } from "./lib/deal-score-offline.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join("|") !== [...keys].sort().join("|")) {
    throw new SafetyError("CONFIG_REJECTED");
  }
}
const identifier = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/** Nonsecret prerequisites only. Valid shape is NOT proof of authorization/isolation. */
export function validateFutureConfiguration(config, now = Date.now()) {
  exactKeys(config, ["schemaVersion", "environment", "authorization", "endpoint",
    "snapshotReference", "credentialReference", "access", "isolation"]);
  exactKeys(config.authorization, ["reference", "expiresAt"]);
  exactKeys(config.endpoint, ["host", "port", "database", "role", "tlsServerName",
    "certificateSha256", "allowedAddresses"]);
  exactKeys(config.isolation, ["operatorConfirmedNonProduction", "productionCredentialsExcluded",
    "networkRestrictedToApprovedInstance"]);
  const endpoint = config.endpoint;
  const hostname = (value) => typeof value === "string" && value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(value);
  if (config.schemaVersion !== 1 || config.environment !== "non-production" ||
      config.access !== "read-only" ||
      !identifier(config.authorization.reference) ||
      typeof config.authorization.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(config.authorization.expiresAt)) ||
      Date.parse(config.authorization.expiresAt) <= now ||
      !identifier(config.snapshotReference) || !identifier(config.credentialReference) ||
      !hostname(endpoint.host) || !hostname(endpoint.tlsServerName) ||
      !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 ||
      !identifier(endpoint.database) || !identifier(endpoint.role) ||
      typeof endpoint.certificateSha256 !== "string" ||
      !/^[a-f0-9]{64}$/i.test(endpoint.certificateSha256) ||
      !Array.isArray(endpoint.allowedAddresses) || !endpoint.allowedAddresses.length ||
      !endpoint.allowedAddresses.every((value) => typeof value === "string" && net.isIP(value)) ||
      !Object.values(config.isolation).every((value) => value === true)) {
    throw new SafetyError("CONFIG_REJECTED");
  }
  return { configurationShapeValid: true, operatorClaimsNotIndependentlyVerified: true,
    databaseExecutionAuthorized: false };
}

export function parseArguments(args) {
  // Deny every DB phase before reading files or importing application dependencies.
  if (args.length === 1 && args[0] === "--offline") return {};
  if (args.length === 3 && args[0] === "--offline" && args[1] === "--config" && args[2]) {
    return { configPath: args[2] };
  }
  throw new SafetyError("OFFLINE_ONLY_DATABASE_PHASES_UNAVAILABLE");
}

export async function run(args) {
  const { configPath } = parseArguments(args);
  let futureConfiguration = { supplied: false, databaseExecutionAuthorized: false };
  if (configPath) {
    let config;
    try {
      const contents = readFileSync(configPath, "utf8");
      if (Buffer.byteLength(contents) > 16_384) throw new SafetyError("CONFIG_REJECTED");
      config = JSON.parse(contents);
    } catch {
      throw new SafetyError("CONFIG_REJECTED");
    }
    futureConfiguration = { supplied: true, ...validateFutureConfiguration(config) };
  }
  return { ...await assessOffline(root), futureConfiguration };
}

/** Never print raw errors, arguments, configuration, connection strings or SQL params. */
export async function cli(args, write = (text) => process.stdout.write(text)) {
  try {
    write(`${JSON.stringify(await run(args), null, 2)}\n`);
    return 0;
  } catch (error) {
    write(`${JSON.stringify({ status: "REFUSED", code: error instanceof SafetyError
      ? error.code : "OFFLINE_CHECK_FAILED", databaseExecutionAuthorized: false })}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}
