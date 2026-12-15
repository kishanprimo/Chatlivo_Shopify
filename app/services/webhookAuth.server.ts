import { createHmac, timingSafeEqual } from "node:crypto";

export interface VerifiedWebhook {
  shop: string;
  topic: string;
  payload: unknown;
}

// Verifies a webhook's HMAC without touching the shop's session.
//
// authenticate.webhook() also loads the offline session and, because
// expiringOfflineAccessTokens is on, refreshes an expired token first. After
// an uninstall Shopify rejects that refresh, so authenticate.webhook throws a
// 500 before the handler runs and Shopify retries the webhook for hours.
// app/uninstalled and the compliance topics never need an Admin API client,
// so they verify the signature here instead.
//
// Throws a 401 response on a bad signature (App Store review requires it).
export async function verifyWebhook(request: Request): Promise<VerifiedWebhook> {
  if (request.method !== "POST") {
    throw new Response(undefined, { status: 405 });
  }

  const secret = process.env.SHOPIFY_API_SECRET || "";
  const hmacHeader = request.headers.get("x-shopify-hmac-sha256") || "";
  const rawBody = await request.text();

  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const received = Buffer.from(hmacHeader, "base64");

  if (
    !secret ||
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    throw new Response(undefined, { status: 401, statusText: "Unauthorized" });
  }

  const shop = request.headers.get("x-shopify-shop-domain") || "";
  // Header is e.g. "app/uninstalled"; match the SHOP_REDACT style used before
  const topic = (request.headers.get("x-shopify-topic") || "")
    .toUpperCase()
    .replace(/\//g, "_");

  if (!shop || !topic) {
    throw new Response(undefined, { status: 400, statusText: "Bad Request" });
  }

  let payload: unknown = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    throw new Response(undefined, { status: 400, statusText: "Bad Request" });
  }

  return { shop, topic, payload };
}
