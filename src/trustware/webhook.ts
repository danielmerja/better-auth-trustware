/**
 * Trustware webhooks follow Standard Webhooks v1 (symmetric HMAC-SHA256).
 * https://docs.trustware.io/webhooks/verify-signatures
 *
 * Uses Web Crypto only, so it runs on Node and edge runtimes alike.
 */

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export type TrustwareWebhookEventType =
  | "route_intent.submitted"
  | "route_intent.bridging"
  | "route_intent.success"
  | "route_intent.failed"
  | "route_intent.expired"
  | "route_intent.source_tx_replaced"
  | "route_intent.approve_confirmed"
  | "route_intent.destination_tx_seen"
  // Trustware may add types; unknown ones must be acknowledged, not rejected.
  | (string & {});

export interface TrustwareWebhookEvent {
  type: TrustwareWebhookEventType;
  /** When the change happened (not when this attempt was sent). */
  timestamp: string;
  apiVersion: string;
  /** Per route intent, starting at 1. Delivery is unordered; compare this. */
  sequence: number;
  /** Dashboard test event: sample data, never a real payment. */
  test: boolean;
  /** The `/status` body as the change left it (snake_case). */
  data: Record<string, unknown> & { intent_id: string; status: string };
}

export type TrustwareWebhookErrorReason =
  | "missing_headers"
  | "bad_timestamp"
  | "timestamp_out_of_tolerance"
  | "signature_mismatch"
  | "invalid_payload";

export class TrustwareWebhookError extends Error {
  readonly name = "TrustwareWebhookError";
  constructor(readonly reason: TrustwareWebhookErrorReason) {
    super(`Trustware webhook rejected: ${reason}`);
  }
}

export function assertTolerance(seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("[better-auth-trustware] webhook tolerance must be a non-negative number of seconds");
  }
}

/** Decode a `whsec_…` secret into the HMAC key. Throws on anything that isn't one. */
export function decodeWebhookSecret(secret: string): Uint8Array<ArrayBuffer> {
  const encoded = typeof secret === "string" ? secret.trim().replace(/^whsec_/, "") : "";
  const bytes = encoded ? decodeBase64(encoded) : undefined;
  if (!bytes || bytes.length === 0) {
    // Never echo the value: it's a secret.
    throw new Error("[better-auth-trustware] webhook secret must be `whsec_` followed by base64");
  }
  return bytes;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

export interface VerifyTrustwareWebhookArgs {
  /** The exact bytes received. A parsed and re-serialized body will not verify. */
  rawBody: string | Uint8Array;
  headers: Headers | Record<string, string | string[] | undefined>;
  /** The signing secret(s) from the Client Dashboard. Several are tried, for rotation. */
  secret: string | string[];
  now?: Date;
  toleranceSeconds?: number;
}

export interface VerifiedTrustwareWebhook {
  /** `webhook-id`: unique per event and stable across retries. */
  id: string;
  event: TrustwareWebhookEvent;
}

/** Verify a delivery and return its event, or throw `TrustwareWebhookError`. */
export async function verifyTrustwareWebhook(args: VerifyTrustwareWebhookArgs): Promise<VerifiedTrustwareWebhook> {
  const header = (name: string): string | undefined => {
    if (args.headers instanceof Headers) return args.headers.get(name) ?? undefined;
    const value = args.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  const id = header("webhook-id");
  const timestamp = header("webhook-timestamp");
  const signatures = header("webhook-signature");
  if (!id || !timestamp || !signatures) throw new TrustwareWebhookError("missing_headers");

  if (!/^[0-9]+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp))) {
    throw new TrustwareWebhookError("bad_timestamp");
  }
  const nowSeconds = Math.floor((args.now ?? new Date()).getTime() / 1000);
  const tolerance = args.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  // NaN would make the comparison below always pass, silently allowing replays.
  assertTolerance(tolerance);
  if (Math.abs(nowSeconds - Number(timestamp)) > tolerance) {
    throw new TrustwareWebhookError("timestamp_out_of_tolerance");
  }

  const body = typeof args.rawBody === "string" ? new TextEncoder().encode(args.rawBody) : args.rawBody;
  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);

  const candidates = signatures
    .split(" ")
    .slice(0, 10)
    .map((entry) => {
      const [version, signature] = entry.split(",");
      return version === "v1" && signature ? decodeBase64(signature) : undefined;
    })
    .filter((s) => s !== undefined);

  let verified = false;
  for (const secret of Array.isArray(args.secret) ? args.secret : [args.secret]) {
    const key = await crypto.subtle.importKey("raw", decodeWebhookSecret(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    for (const candidate of candidates) {
      // `verify` compares in constant time.
      if (await crypto.subtle.verify("HMAC", key, candidate, signed)) verified = true;
    }
  }
  if (!verified) throw new TrustwareWebhookError("signature_mismatch");

  return { id, event: parseEvent(new TextDecoder().decode(body)) };
}

function parseEvent(text: string): TrustwareWebhookEvent {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new TrustwareWebhookError("invalid_payload");
  }
  if (!json || typeof json.type !== "string" || !json.data || typeof json.data.intent_id !== "string") {
    throw new TrustwareWebhookError("invalid_payload");
  }
  return { ...json, test: json.test === true } as TrustwareWebhookEvent;
}
