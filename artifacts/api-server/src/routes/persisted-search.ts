import { Router, type IRouter } from "express";
import { SearchVehiclesResponse } from "@workspace/api-zod";
import { searchPersistedVehicles } from "../lib/persisted-search";
import { parseSearchQuery, SearchValidationError } from "../lib/persisted-search-query";

// Shared across this process's public callers, independent of Clerk sessions.
// No Redis/distributed limiter exists; multi-instance limits are documented.
export function createPersistedSearchRouter() {
  const router: IRouter = Router();
  const clients = new Map<string, { count: number; reset: number }>();
  let globalWindow = { count: 0, reset: 0 };
  let activeQueries = 0;
  router.get("/search/vehicles", async (req, res): Promise<void> => {
    const now = Date.now();
    res.set("Cache-Control", "no-store");
    if (globalWindow.reset <= now) {
      globalWindow = { count: 0, reset: now + 60_000 };
      for (const [key, value] of clients) if (value.reset <= now) clients.delete(key);
    }
    // Do not trust caller-supplied X-Forwarded-For. Express trust proxy remains
    // unchanged; use the socket peer/IP chosen by existing server configuration.
    const key = req.ip || req.socket.remoteAddress || "unknown";
    let client = clients.get(key);
    if (!client || client.reset <= now) {
      if (clients.size >= 4096 && !clients.has(key)) {
        res.set("Retry-After", "60").status(429).json({ error: { code: "RATE_LIMITED", message: "Search capacity reached; retry later." } });
        return;
      }
      client = { count: 0, reset: now + 60_000 };
      clients.set(key, client);
    }
    globalWindow.count++;
    client.count++;
    if (client.count > 60 || globalWindow.count > 300) {
      const retryAt = Math.max(client.count > 60 ? client.reset : now, globalWindow.count > 300 ? globalWindow.reset : now);
      res.set("Retry-After", String(Math.max(1, Math.ceil((retryAt - now) / 1000))))
        .status(429).json({ error: { code: "RATE_LIMITED", message: "Search rate limit exceeded; retry later." } });
      return;
    }
    let query;
    try {
      query = parseSearchQuery(req.originalUrl.split("?").slice(1).join("?"), now);
    } catch (error) {
      if (!(error instanceof SearchValidationError)) throw error;
      res.status(400).json({ error: { code: "INVALID_QUERY", message: error.message } });
      return;
    }
    if (activeQueries >= 4) {
      res.set("Retry-After", "1").status(503).json({ error: { code: "SEARCH_BUSY", message: "Search capacity reached; retry later." } });
      return;
    }
    activeQueries++;
    try {
      res.json(SearchVehiclesResponse.parse(await searchPersistedVehicles(query, now)));
    } catch {
      // Explicit failure; never retry via the live inventory API.
      res.status(503).json({ error: { code: "SEARCH_UNAVAILABLE", message: "Persisted search is temporarily unavailable; no live fallback was attempted." } });
    } finally {
      activeQueries--;
    }
  });
  // Unsupported methods must not fall through into authentication middleware.
  router.all("/search/vehicles", (_req, res) => {
    res.set("Allow", "GET, HEAD").status(405).json({
      error: { code: "METHOD_NOT_ALLOWED", message: "Persisted vehicle search supports GET and HEAD only." },
    });
  });
  return router;
}

export default createPersistedSearchRouter();
