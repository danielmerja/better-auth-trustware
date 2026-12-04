#!/usr/bin/env node
/**
 * Standalone receiver for trying Trustware webhooks against this package's
 * verifier. It only verifies and lists deliveries; it changes no billing state.
 *
 *   pnpm build
 *   TRUSTWARE_WEBHOOK_SECRET=whsec_... node scripts/webhook-receiver.mjs
 *
 * Trustware needs a public HTTPS URL, e.g. `cloudflared tunnel --url http://localhost:8787`.
 */
import { createServer } from "node:http";
import { verifyTrustwareWebhook } from "../dist/index.js";

const secret = process.env.TRUSTWARE_WEBHOOK_SECRET;
if (!secret) {
  console.error("Missing TRUSTWARE_WEBHOOK_SECRET");
  process.exit(2);
}
const port = Number(process.env.PORT ?? 8787);
const deliveries = [];
const rejected = [];
const seenIds = new Set();

createServer((req, res) => {
  // The tunnel makes this public, so only show delivery contents to this machine.
  if (req.method === "GET" && req.url === "/events") {
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ deliveries, rejected }, null, 2));
  }
  if (req.method !== "POST") return res.writeHead(404).end();

  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 512 * 1024) return req.destroy();
    chunks.push(chunk);
  });
  req.on("end", async () => {
    try {
      const { id, event } = await verifyTrustwareWebhook({ rawBody: Buffer.concat(chunks), headers: req.headers, secret });
      const duplicate = seenIds.has(id);
      seenIds.add(id);
      deliveries.push({ id, duplicate, ...event });
      console.log(
        `VERIFIED ${event.type} sequence=${event.sequence} test=${event.test} status=${event.data.status}` +
          ` refunded=${event.data.refunded ?? "-"}${duplicate ? " DUPLICATE" : ""}`,
      );
      res.writeHead(204).end();
    } catch (error) {
      rejected.push({ at: new Date().toISOString(), reason: error.reason ?? error.message });
      console.log(`REJECTED ${error.reason ?? error.message}`);
      res.writeHead(400).end();
    }
  });
}).listen(port, "127.0.0.1", () => console.log(`listening on http://localhost:${port}  (GET /events to review)`));
