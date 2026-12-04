import { createAuthEndpoint } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import { HIDE_METADATA } from "better-auth";
import type { Billing } from "../core/billing";
import { syncIntent } from "../core/payments";
import { payments, runHook } from "../core/store";
import { TRUSTWARE_ERROR_CODES as E } from "../error-codes";
import { type VerifiedTrustwareWebhook, TrustwareWebhookError, verifyTrustwareWebhook } from "../trustware/webhook";

/** Trustware documents bodies of at most 256 KiB. */
const MAX_BODY_BYTES = 512 * 1024;
/** Trustware gives up after 15 s, so answer before that. */
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Read the body without ever holding more than the limit or waiting past the
 * deadline: nothing is authenticated yet. Throws if the client stalls or aborts.
 */
async function readLimited(request: Request, timeoutMs: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return undefined;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const drain = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) return false;
      chunks.push(value);
    }
  };
  let complete = false;
  try {
    complete = await withDeadline(drain(), timeoutMs);
  } finally {
    // Not awaited: cancelling a stalled upload must not stall the response.
    if (!complete) void reader.cancel().catch(() => {});
  }
  if (!complete) return undefined;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not finished after ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Receives Trustware webhooks. A delivery is only a prompt to look: after
 * checking the signature the plugin re-reads `/status` and settles from that, so
 * duplicates, reordering and even a leaked signing secret can't credit money.
 *
 * Answers 204 once handled, 400 for anything that fails verification, and 503
 * when Trustware should retry. Never 410, which would disable the webhook.
 */
export const webhook = (billing: Billing) =>
  createAuthEndpoint(
    "/trustware/webhook",
    {
      method: "POST",
      // The signature covers the exact bytes, so the body must not be parsed first.
      disableBody: true,
      metadata: { ...HIDE_METADATA, openapi: { operationId: "trustwareWebhook" } },
    },
    async (ctx) => {
      const config = billing.options.webhook;
      if (!config?.secret) throw APIError.from("FORBIDDEN", E.WEBHOOK_NOT_CONFIGURED);
      const request = ctx.request;
      if (!request) throw APIError.from("BAD_REQUEST", E.INVALID_WEBHOOK);
      const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let rawBody: Uint8Array | undefined;
      try {
        rawBody = await readLimited(request, timeoutMs);
      } catch {
        throw APIError.from("BAD_REQUEST", E.INVALID_WEBHOOK);
      }
      if (!rawBody) throw APIError.from("PAYLOAD_TOO_LARGE", E.INVALID_WEBHOOK);

      let delivery: VerifiedTrustwareWebhook;
      try {
        delivery = await verifyTrustwareWebhook({
          rawBody,
          headers: request.headers,
          secret: config.secret,
          now: billing.now(),
          toleranceSeconds: config.toleranceSeconds,
        });
      } catch (error) {
        if (!(error instanceof TrustwareWebhookError)) throw error;
        ctx.context.logger.warn(`[better-auth-trustware] ${error.message}`);
        throw APIError.from("BAD_REQUEST", E.INVALID_WEBHOOK);
      }
      const { id: webhookId, event } = delivery;

      const handle = async () => {
        // Dashboard test events carry sample data and must never move billing state.
        let payment = event.test ? null : await payments.byIntent(ctx, event.data.intent_id);
        if (payment) payment = await syncIntent(ctx, billing, payment);
        await runHook(ctx, "onWebhookEvent", () =>
          billing.options.onWebhookEvent?.({ webhookId, event, payment: payment ?? undefined }, ctx),
        );
      };
      try {
        // On timeout the work carries on; a retried delivery is harmless.
        await withDeadline(handle(), timeoutMs);
      } catch (error) {
        ctx.context.logger.warn(
          `[better-auth-trustware] webhook ${webhookId}: could not handle intent ${event.data.intent_id}, asking for a retry: ${error instanceof Error ? error.message : error}`,
        );
        throw APIError.from("SERVICE_UNAVAILABLE", E.PAYMENT_PROVIDER_UNAVAILABLE);
      }
      return new Response(null, { status: 204 });
    },
  );
