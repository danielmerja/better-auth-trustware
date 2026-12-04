import { describe, expect, it, vi } from "vitest";
import { createMockTrustware, signTrustwareWebhook } from "../src/testing";
import { TrustwareApiError } from "../src/trustware/api";
import { verifyTrustwareWebhook } from "../src/trustware/webhook";
import { expectApiError, setup } from "./helpers";

// The published test vector: https://docs.trustware.io/webhooks/verify-signatures
const SECRET = "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const NEXT_SECRET = "whsec_ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";
const BODY =
  '{"type":"route_intent.expired","timestamp":"2026-11-05T12:00:00Z","apiVersion":"v1","sequence":1,"test":true,"data":{"intent_id":"00000000-0000-0000-0000-000000000000","status":"expired","intent_status":"expired","create_date":"2026-11-04T11:00:00Z","expiresAt":"2026-11-04T11:30:00Z"}}';
const HEADERS = {
  "webhook-id": "5b1f0c2e-8d1a-4c3b-9e7f-2a6d4b8c0e11",
  "webhook-timestamp": "1793880000",
  "webhook-signature": "v1,sbS7GSClJCsZ7SSApW5El8T5YQX8iAw6MbNqsC8I1L4=",
};
const AT = new Date(1793880000 * 1000);
const verify = (over: Partial<Parameters<typeof verifyTrustwareWebhook>[0]> = {}) =>
  verifyTrustwareWebhook({ rawBody: BODY, headers: HEADERS, secret: SECRET, now: AT, ...over });

describe("verifyTrustwareWebhook", () => {
  it("accepts Trustware's published test vector", async () => {
    expect(BODY.length).toBe(286);
    const { id, event } = await verify();
    expect(id).toBe(HEADERS["webhook-id"]);
    expect(event).toMatchObject({ type: "route_intent.expired", sequence: 1, test: true });
  });

  it("accepts either signature during a rotation", async () => {
    const headers = {
      ...HEADERS,
      "webhook-signature": `v1,7UkMaBGrsLRtlYA83JdeAm4quCwy4DPbFInDwHGtwac= ${HEADERS["webhook-signature"]}`,
    };
    await verify({ headers, secret: SECRET });
    await verify({ headers, secret: NEXT_SECRET });
    await verify({ secret: [NEXT_SECRET, SECRET] });
  });

  it.each([
    ["a changed body", { rawBody: BODY.replace('"sequence":1', '"sequence":2') }, "signature_mismatch"],
    ["the wrong secret", { secret: NEXT_SECRET }, "signature_mismatch"],
    ["a changed id", { headers: { ...HEADERS, "webhook-id": "other" } }, "signature_mismatch"],
    ["another version", { headers: { ...HEADERS, "webhook-signature": HEADERS["webhook-signature"].replace("v1,", "v2,") } }, "signature_mismatch"],
    ["a missing header", { headers: { "webhook-id": "x", "webhook-timestamp": "1" } }, "missing_headers"],
    ["a non-integer timestamp", { headers: { ...HEADERS, "webhook-timestamp": "1.7e9" } }, "bad_timestamp"],
    ["a replay", { now: new Date(AT.getTime() + 301_000) }, "timestamp_out_of_tolerance"],
    ["a future timestamp", { now: new Date(AT.getTime() - 301_000) }, "timestamp_out_of_tolerance"],
  ])("rejects %s", async (_label, over, reason) => {
    await expect(verify(over as any)).rejects.toMatchObject({ reason });
  });
});

async function webhookSetup(overrides: Parameters<typeof setup>[0] = {}) {
  const events: any[] = [];
  const onPaymentFailed = vi.fn();
  const onInvoicePaid = vi.fn();
  const t = await setup({
    webhook: { secret: SECRET },
    onWebhookEvent: (d) => void events.push(d),
    onPaymentFailed,
    onInvoicePaid,
    // Only the webhook may settle anything in these tests.
    advanced: { lazyReconcile: false },
    ...overrides,
  });

  const send = async (
    intentId: string,
    opts: { type?: string; test?: boolean; secret?: string; body?: string; sequence?: number } = {},
  ) => {
    const body =
      opts.body ??
      JSON.stringify({
        type: opts.type ?? "route_intent.success",
        timestamp: t.clock.now.toISOString(),
        apiVersion: "v1",
        sequence: opts.sequence ?? 1,
        test: opts.test ?? false,
        data: { intent_id: intentId, status: "success" },
      });
    const headers = await signTrustwareWebhook({ body, secret: opts.secret ?? SECRET, now: t.clock.now });
    return t.auth.handler(new Request("http://localhost:3000/api/auth/trustware/webhook", { method: "POST", headers, body }));
  };

  /** Check out and prepare a payment. `report: false` means the payer never sends us the hash. */
  const start = async (report = true) => {
    const { invoice } = await t.auth.api.trustwareCheckout({ headers: t.headers, body: { plan: "pro" } });
    const prepared = await t.auth.api.trustwarePayInvoice({
      headers: t.headers,
      body: { invoiceId: invoice!.id, fromChain: "1", fromToken: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", fromAddress: "0x2222222222222222222222222222222222222222" },
    });
    if (report) {
      await t.auth.api.trustwareSubmitReceipt({ headers: t.headers, body: { paymentId: prepared.paymentId, txHash: `0x${"c".repeat(64)}` } });
    }
    return { invoiceId: invoice!.id, ...prepared };
  };

  const read = async (invoiceId: string) => {
    const ctx = await t.auth.$context;
    return {
      invoice: await ctx.adapter.findOne<any>({ model: "trustwareInvoice", where: [{ field: "id", value: invoiceId }] }),
      payments: await ctx.adapter.findMany<any>({ model: "trustwarePayment", where: [{ field: "invoiceId", value: invoiceId }] }),
    };
  };
  return { ...t, send, start, read, events, onPaymentFailed, onInvoicePaid };
}

describe("POST /trustware/webhook", () => {
  it("settles an invoice on success and answers 204", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    t.mock.settle(p.intentId);
    const response = await t.send(p.intentId);
    expect(response.status).toBe(204);
    const { invoice } = await t.read(p.invoiceId);
    expect(invoice).toMatchObject({ status: "paid", fulfilled: true });
    expect(t.events).toHaveLength(1);
    expect(t.events[0].payment).toMatchObject({ status: "success", credited: true });
  });

  it("ignores what the payload claims: only /status can credit", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    expect((await t.send(p.intentId, { type: "route_intent.success" })).status).toBe(204);
    const { invoice, payments } = await t.read(p.invoiceId);
    expect(invoice.status).toBe("open");
    expect(payments[0].credited).toBe(false);
  });

  it("credits and fulfils once under concurrent and repeated deliveries", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    t.mock.settle(p.intentId);
    const responses = await Promise.all([1, 2, 3, 4, 5].map((sequence) => t.send(p.intentId, { sequence })));
    expect(responses.map((r) => r.status)).toEqual([204, 204, 204, 204, 204]);
    await t.send(p.intentId);
    expect(t.onInvoicePaid).toHaveBeenCalledTimes(1);
  });

  it("reports a failure once, even when deliveries race", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    t.mock.fail(p.intentId);
    await Promise.all([1, 2, 3].map((sequence) => t.send(p.intentId, { type: "route_intent.failed", sequence })));
    expect(t.onPaymentFailed).toHaveBeenCalledTimes(1);
    expect((await t.read(p.invoiceId)).payments[0].status).toBe("failed");
  });

  it("credits a payment Trustware committed that the payer never reported", async () => {
    const t = await webhookSetup();
    const p = await t.start(false);
    await t.mock.receipt(p.intentId, `0x${"d".repeat(64)}`);
    t.mock.settle(p.intentId);
    expect((await t.send(p.intentId)).status).toBe(204);
    const { invoice, payments } = await t.read(p.invoiceId);
    expect(invoice.status).toBe("paid");
    expect(payments[0].sourceTxHash).toBe(`0x${"d".repeat(64)}`);
  });

  it("leaves an unpaid intent alone", async () => {
    const t = await webhookSetup();
    const p = await t.start(false);
    await t.send(p.intentId, { type: "route_intent.approve_confirmed" });
    expect((await t.read(p.invoiceId)).payments[0].status).toBe("created");
  });

  it("never acts on test events", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    t.mock.settle(p.intentId);
    const polls = t.mock.calls.status;
    expect((await t.send(p.intentId, { test: true })).status).toBe(204);
    expect((await t.read(p.invoiceId)).invoice.status).toBe("open");
    expect(t.events[0].event.test).toBe(true);
    expect(t.mock.calls.status).toBe(polls);
  });

  it("acknowledges unknown intents and event types", async () => {
    const t = await webhookSetup();
    expect((await t.send("not-ours")).status).toBe(204);
    expect((await t.send("not-ours", { type: "route_intent.something_new" })).status).toBe(204);
  });

  it("asks for a retry when /status is unavailable, then succeeds", async () => {
    const t = await webhookSetup();
    const p = await t.start();
    t.mock.settle(p.intentId);
    t.mock.failNext("status");
    expect((await t.send(p.intentId)).status).toBe(503);
    expect((await t.send(p.intentId)).status).toBe(204);
    expect((await t.read(p.invoiceId)).invoice.status).toBe("paid");
  });

  it("rejects a bad signature with 400 and runs nothing", async () => {
    const t = await webhookSetup();
    expect((await t.send("x", { secret: NEXT_SECRET })).status).toBe(400);
    expect(t.events).toHaveLength(0);
  });

  it("rejects a signed body that isn't an event, and an oversized one", async () => {
    const t = await webhookSetup();
    expect((await t.send("x", { body: "{}" })).status).toBe(400);
    expect((await t.send("x", { body: "a".repeat(600_000) })).status).toBe(413);
  });

  it("is off until a secret is configured", async () => {
    const t = await webhookSetup({ webhook: { secret: undefined } });
    expect((await t.send("x")).status).toBe(403);
  });

  it("refuses to start with a malformed secret, without printing it", async () => {
    await expect(setup({ webhook: { secret: "not base64!!" }, trustware: createMockTrustware() })).rejects.toThrow(/whsec_/);
    await expect(setup({ webhook: { secret: "not base64!!" } })).rejects.not.toThrow(/not base64/);
  });
});

describe("regressions from review", () => {
  const unsignedStream = (chunks: number) => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled++ >= chunks) return controller.close();
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    return { body, pulled: () => pulled };
  };

  it("stops reading an oversized body that declares no length", async () => {
    const t = await webhookSetup();
    const stream = unsignedStream(1000);
    const response = await t.auth.handler(
      new Request("http://localhost:3000/api/auth/trustware/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream.body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(stream.pulled()).toBeLessThan(20);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("refuses a tolerance of %s", async (toleranceSeconds) => {
    await expect(verify({ toleranceSeconds })).rejects.toThrow(/tolerance/);
    await expect(setup({ webhook: { secret: SECRET, toleranceSeconds } })).rejects.toThrow(/tolerance/);
  });

  /** Make the webhook arrive while Trustware is still handling the receipt. */
  const deliverDuringReceipt = async (outcome: "settle" | "fail") => {
    const mock = createMockTrustware();
    const original = mock.receipt.bind(mock);
    const t = await webhookSetup({ trustware: mock });
    mock.receipt = async (intentId, txHash) => {
      await original(intentId, txHash);
      mock[outcome](intentId);
      expect((await t.send(intentId)).status).toBe(204);
    };
    const p = await t.start();
    return { ...t, p };
  };

  it("does not let a receipt undo a settlement", async () => {
    const t = await deliverDuringReceipt("settle");
    const { payments } = await t.read(t.p.invoiceId);
    expect(payments[0]).toMatchObject({ status: "success", credited: true });
  });

  it("does not let a receipt undo a failure", async () => {
    const t = await deliverDuringReceipt("fail");
    expect((await t.read(t.p.invoiceId)).payments[0].status).toBe("failed");
    expect(t.onPaymentFailed).toHaveBeenCalledTimes(1);
  });

  it("does not call the payment that paid an invoice an overpayment, whoever flips it", async () => {
    const onOverpayment = vi.fn();
    const t = await webhookSetup({ onOverpayment });
    const p = await t.start();
    t.mock.settle(p.intentId, { toAmount: 20_000_000n });
    const { adapter } = await t.auth.$context;
    const updateMany = adapter.updateMany.bind(adapter);
    let raced = false;
    adapter.updateMany = async (args: any) => {
      const count = await updateMany(args);
      if (!raced && args.update.credited === true) {
        raced = true;
        await t.send(p.intentId, { sequence: 2 });
      }
      return count;
    };
    await t.send(p.intentId);
    expect(raced).toBe(true);
    expect((await t.read(p.invoiceId)).invoice.status).toBe("paid");
    expect(onOverpayment).not.toHaveBeenCalled();
  });

  it("answers 503 before Trustware's deadline when /status hangs", async () => {
    const mock = createMockTrustware();
    const t = await webhookSetup({ trustware: mock, webhook: { secret: SECRET, timeoutMs: 50 } });
    const p = await t.start();
    mock.status = () => new Promise(() => {});
    expect((await t.send(p.intentId)).status).toBe(503);
  });

  it("keeps its own polling schedule", async () => {
    const mock = createMockTrustware();
    const status = mock.status.bind(mock);
    mock.status = async (id) => ({ ...(await status(id)), nextPollAt: new Date("2030-01-01") });
    const t = await webhookSetup({ trustware: mock });
    const p = await t.start();
    const { payments } = await t.read(p.invoiceId);
    expect(new Date(payments[0].nextPollAt).getTime()).toBe(t.clock.now.getTime() + 10_000);
  });

  it("waits for a verified amount when verifyPayment only returns true", async () => {
    const t = await webhookSetup({ verifyPayment: () => true });
    const p = await t.start();
    t.mock.settle(p.intentId, { landedAmountVerified: false });
    await t.send(p.intentId);
    expect((await t.read(p.invoiceId)).invoice.status).toBe("open");
  });

  it("does not invite a second payment when a receipt is refused", async () => {
    const t = await webhookSetup();
    const p = await t.start(false);
    t.mock.failNext("receipt", new TrustwareApiError("mismatch", { status: 400, code: "payer_mismatch" }));
    await expectApiError(
      t.auth.api.trustwareSubmitReceipt({ headers: t.headers, body: { paymentId: p.paymentId, txHash: `0x${"e".repeat(64)}` } }),
      "PAYMENT_RECEIPT_REJECTED",
    );
  });

  it("treats providers_failed as temporary and returns the route deadline", async () => {
    const t = await webhookSetup();
    const p = await t.start(false);
    expect(p.expiresAt).toEqual(expect.any(String));
    t.mock.failNext(
      "route",
      new TrustwareApiError("down", { status: 503, code: "providers_failed", providers: [{ name: "a", outcome: "declined", code: "amount_too_low" }] }),
    );
    await expectApiError(
      t.auth.api.trustwarePayInvoice({
        headers: t.headers,
        body: { invoiceId: p.invoiceId, fromChain: "1", fromToken: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", fromAddress: "0x2222222222222222222222222222222222222222" },
      }),
      "PAYMENT_PROVIDER_UNAVAILABLE",
    );
  });
});

describe("regressions from re-review", () => {
  const post = (t: Awaited<ReturnType<typeof webhookSetup>>, body: ReadableStream<Uint8Array>) =>
    t.auth.handler(
      new Request("http://localhost:3000/api/auth/trustware/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
    );

  it("gives up on a client that stalls mid-body", async () => {
    const t = await webhookSetup({ webhook: { secret: SECRET, timeoutMs: 50 } });
    const stalled = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(1)) });
    expect((await post(t, stalled)).status).toBe(400);
  });

  it("answers 400 when the upload aborts", async () => {
    const t = await webhookSetup();
    const aborted = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error("aborted")) });
    expect((await post(t, aborted)).status).toBe(400);
  });

  it("treats a rejected API key on receipt as temporary", async () => {
    const t = await webhookSetup();
    const p = await t.start(false);
    t.mock.failNext("receipt", new TrustwareApiError("bad key", { status: 401 }));
    await expectApiError(
      t.auth.api.trustwareSubmitReceipt({ headers: t.headers, body: { paymentId: p.paymentId, txHash: `0x${"f".repeat(64)}` } }),
      "PAYMENT_PROVIDER_UNAVAILABLE",
    );
  });
});
