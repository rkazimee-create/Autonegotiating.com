import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { Webhook } from "svix";
import router from "./routes";
import { logger } from "./lib/logger";
import { WebhookHandlers } from "./lib/webhookHandlers";
import { handleInboundEmail } from "./routes/inbound-email";
import vehiclePageRouter from "./routes/vehicle-page";
import seoRouter from "./routes/seo";
import healthRouter from "./routes/health";
import persistedSearchRouter from "./routes/persisted-search";

const app: Express = express();

// Register Stripe webhook route BEFORE other middleware
// Webhook needs raw Buffer, not parsed JSON
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) {
      res.status(400).json({ error: "Missing stripe-signature" });
      return;
    }
    try {
      const sig = Array.isArray(signature) ? signature[0] : signature;
      await WebhookHandlers.processWebhook(req.body as Buffer, sig);
      res.status(200).json({ received: true });
    } catch (err: any) {
      logger.error({ err }, "Webhook error");
      res.status(400).json({ error: "Webhook processing error" });
    }
  },
);

// Register Resend inbound webhook BEFORE express.json() — Svix signature
// verification needs the raw request body, not the parsed JSON.
app.post(
  "/api/webhooks/resend-inbound",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret) {
      logger.error("RESEND_WEBHOOK_SECRET is not configured; rejecting inbound webhook");
      res.status(500).json({ error: "Webhook not configured" });
      return;
    }

    const svixId = req.headers["svix-id"];
    const svixTimestamp = req.headers["svix-timestamp"];
    const svixSignature = req.headers["svix-signature"];

    if (!svixId || !svixTimestamp || !svixSignature) {
      res.status(400).json({ error: "Missing svix signature headers" });
      return;
    }

    let payload: unknown;
    try {
      const wh = new Webhook(secret);
      payload = wh.verify(req.body as Buffer, {
        "svix-id": svixId as string,
        "svix-timestamp": svixTimestamp as string,
        "svix-signature": svixSignature as string,
      });
    } catch (err) {
      logger.warn({ err }, "Inbound webhook signature verification failed");
      res.status(401).json({ error: "Invalid signature" });
      return;
    }

    await handleInboundEmail(payload, res);
  },
);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);
app.use(cors());
// Vehicle detail pages are public SEO documents and must remain accessible to
// crawlers without a Clerk session.
app.use(vehiclePageRouter);
app.use(seoRouter);
// Public health/build attestation must not enter authentication handshakes.
app.use("/api", healthRouter);
// Persisted public search must not enter authentication/upstream handshakes.
app.use("/api", persistedSearchRouter);
app.use(clerkMiddleware());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

export default app;
