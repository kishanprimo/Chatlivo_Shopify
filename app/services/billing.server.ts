import type { AdminContext } from "./onboarding.server";
import { chatlivoBackendFetch } from "./chatlivoBackend.server";

// Paid plans of this app are charged by Shopify (Billing API). Prices and
// limits come from the Chatlivo backend (one source of truth with the
// dashboard); the browser only ever sends a plan id.

const BACKEND_TIMEOUT_MS = 8000;

// Test charges are never billed. Development stores cannot pay real charges,
// so they always get test charges; production stores stay real unless the
// SHOPIFY_BILLING_TEST override is set.
const FORCE_TEST_CHARGES = process.env.SHOPIFY_BILLING_TEST === "true";

// Development stores that should behave like a real merchant's (a real charge,
// so Approve stays off without a payment method). Comma-separated domains.
const REAL_CHARGE_SHOPS = (process.env.SHOPIFY_BILLING_REAL_SHOPS ?? "")
  .split(",")
  .map((shop) => shop.trim().toLowerCase())
  .filter(Boolean);

async function needsTestCharge(
  admin: AdminContext["admin"],
  shop: string,
): Promise<boolean> {
  if (REAL_CHARGE_SHOPS.includes(shop.toLowerCase())) return false;
  if (FORCE_TEST_CHARGES) return true;
  try {
    const response = await admin.graphql(
      `#graphql
      query ShopPlan { shop { plan { partnerDevelopment } } }`,
    );
    const json = await response.json();
    return json.data?.shop?.plan?.partnerDevelopment === true;
  } catch {
    return false;
  }
}

export type BillingPlan = {
  id: number;
  name: string;
  price: number;
  billing_cycle: "monthly" | "yearly";
  // Percent off the first billing cycle while an offer runs, else null
  offer_discount_percent?: number | null;
  // Livo AI add-on sold with this plan, price per billing cycle in USD
  ai_addon?: { id: number; name: string; price: number } | null;
  limits: {
    agents: number;
    domains: number;
    // -1 means unlimited
    monthly_chat_visitors: number;
    // Older backends do not send this field
    tags?: number;
    whatsapp_channel: boolean;
    branding: boolean;
  };
};

export type BillingState = {
  current_plan: {
    id: number;
    name: string;
    price: number;
    billing_cycle: string;
  } | null;
  plans: BillingPlan[];
  // A free trial of a paid plan that is running now. It is not a Shopify
  // charge. Older backends do not send this field.
  trial?: { plan_id: number; ends_at: string } | null;
  // The live Shopify charge the backend granted the plan from, if any
  shopify_subscription_id?: string | null;
  // The Livo AI plan the workspace has now, if any
  current_ai_plan_id?: number | null;
};

export type ShopifyCharge = {
  id: string;
  name: string;
  status: string;
  currentPeriodEnd: string | null;
  test: boolean;
};

async function backendJson(path: string, body: unknown) {
  const response = await chatlivoBackendFetch(path, body, {
    timeoutMs: BACKEND_TIMEOUT_MS,
  });
  const json = await response.json().catch(() => null);
  return { ok: response.ok, data: json?.data ?? null };
}

export async function getBillingState(shop: string): Promise<BillingState | null> {
  try {
    const { ok, data } = await backendJson("/shopify/billing/state", {
      shop_domain: shop,
    });
    return ok && data ? (data as BillingState) : null;
  } catch (error) {
    console.error(
      `Billing state failed for ${shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

// The app's charges as Shopify reports them (the source of truth)
export async function getActiveCharges(
  admin: AdminContext["admin"],
): Promise<ShopifyCharge[]> {
  const response = await admin.graphql(`
    query ActiveCharges {
      currentAppInstallation {
        activeSubscriptions {
          id
          name
          status
          currentPeriodEnd
          test
        }
      }
    }
  `);
  const json = await response.json();
  return json.data?.currentAppInstallation?.activeSubscriptions ?? [];
}

// The real status of one charge at Shopify, or null when Shopify no longer
// knows it (for example after an uninstall and reinstall)
export async function getChargeStatus(
  admin: AdminContext["admin"],
  id: string,
): Promise<ShopifyCharge | null> {
  const response = await admin.graphql(
    `#graphql
    query ChargeStatus($id: ID!) {
      node(id: $id) {
        ... on AppSubscription {
          id
          name
          status
          currentPeriodEnd
          test
        }
      }
    }`,
    { variables: { id } },
  );
  const node = (await response.json()).data?.node;
  return node?.id ? (node as ShopifyCharge) : null;
}

// Shopify is the source of truth. When the backend still holds a paid Shopify
// plan that Shopify no longer lists as active (missed uninstall webhook,
// reinstall, cancel in the Shopify admin), ask Shopify for that charge and
// tell the backend what it really is, so the plan can never outlive its charge.
// Returns true when the backend was corrected.
export async function reconcileStaleCharge(
  admin: AdminContext["admin"],
  shop: string,
  listed: ShopifyCharge[],
  backendSubscriptionId: string | null | undefined,
): Promise<boolean> {
  if (!backendSubscriptionId) return false;
  if (listed.some((c) => c.id === backendSubscriptionId)) return false;
  try {
    const charge = await getChargeStatus(admin, backendSubscriptionId);
    // Unknown to Shopify (reinstalled store) counts as cancelled
    await reportCharge(
      shop,
      charge ?? {
        id: backendSubscriptionId,
        name: "",
        status: "CANCELLED",
        currentPeriodEnd: null,
        test: false,
      },
    );
    return true;
  } catch (error) {
    console.error(
      `Stale charge check failed for ${shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

// For pages that show the plan without opening the Plans page (the app Home):
// when the backend holds a paid Shopify plan, check it with Shopify and
// correct the backend if Shopify no longer lists it. No Shopify call is made
// for a workspace without a Shopify charge. Returns true when it corrected.
export async function reconcilePaidPlan({
  admin,
  session,
}: AdminContext): Promise<boolean> {
  const state = await getBillingState(session.shop);
  const id = state?.shopify_subscription_id;
  if (!id) return false;
  try {
    const listed = await getActiveCharges(admin);
    return await reconcileStaleCharge(admin, session.shop, listed, id);
  } catch (error) {
    console.error(
      `Plan check failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

// Tell the backend what Shopify says about a charge; it grants or removes
// paid features from that, never from a URL parameter.
export async function reportCharge(shop: string, charge: ShopifyCharge) {
  try {
    await backendJson("/shopify/billing/status", {
      shop_domain: shop,
      shopify_subscription_id: charge.id,
      status: charge.status,
      current_period_end: charge.currentPeriodEnd,
    });
  } catch (error) {
    console.error(
      `Billing status report failed for ${shop}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

// The running offer as a Shopify discount on the first billing cycle only,
// the same way chatlivo.com sells it
// The offer discounts the plan only: with the Livo AI add-on the discount is
// the amount taken off the plan price, so the add-on stays at full price.
function offerDiscount(plan: BillingPlan, withAddon: boolean) {
  const percent = Number(plan.offer_discount_percent) || 0;
  if (percent <= 0 || percent >= 100) return {};
  return {
    discount: {
      value: withAddon
        ? { amount: Math.round(plan.price * percent) / 100 }
        : { percentage: percent / 100 },
      durationLimitInIntervals: 1,
    },
  };
}

// Opening the approval page can load the plans route twice for one click, and
// each run created its own charge: Shopify showed one, the backend recorded
// the other as the unapproved purchase, so chatlivo.com kept asking to
// approve a charge the merchant had already approved. A repeat request for the
// same plan within this window gets the charge just made. The window is short
// because a declined charge cannot be approved again. One process runs the app
// (see ecosystem.config.cjs), so a module-level map is enough.
const RECENT_CHARGE_MS = 20_000;
const recentCharges = new Map<string, { url: string; at: number }>();

export type SubscribeResult =
  | { confirmationUrl: string; error?: undefined }
  | { error: string; confirmationUrl?: undefined };

// Creates the Shopify charge for a plan and returns Shopify's own
// confirmation URL. Price and interval come from the backend, not the browser.
export async function createCharge(
  { admin, session }: AdminContext,
  planId: number,
  returnUrl: string,
  withAddon = false,
): Promise<SubscribeResult> {
  const state = await getBillingState(session.shop);
  const plan = state?.plans.find((p) => p.id === planId);
  if (!state || !plan) return { error: "This plan is not available." };
  const addon = withAddon ? (plan.ai_addon ?? null) : null;
  if (withAddon && !addon) return { error: "This add-on is not available." };
  if (
    state.current_plan?.id === plan.id &&
    (state.current_ai_plan_id ?? null) === (addon?.id ?? null)
  ) {
    return { error: "You are already on this plan." };
  }
  const recentKey = `${session.shop}:${plan.id}:${addon?.id ?? 0}`;
  const recent = recentCharges.get(recentKey);
  if (recent && Date.now() - recent.at < RECENT_CHARGE_MS) {
    return { confirmationUrl: recent.url };
  }

  // Plan and add-on are one charge, billed together every cycle
  const price = Math.round((plan.price + (addon?.price ?? 0)) * 100) / 100;

  const test = await needsTestCharge(admin, session.shop);
  const response = await admin.graphql(
    `#graphql
    mutation CreateCharge(
      $name: String!
      $returnUrl: URL!
      $test: Boolean
      $lineItems: [AppSubscriptionLineItemInput!]!
    ) {
      appSubscriptionCreate(
        name: $name
        returnUrl: $returnUrl
        test: $test
        lineItems: $lineItems
      ) {
        appSubscription { id }
        confirmationUrl
        userErrors { message }
      }
    }`,
    {
      variables: {
        name: `Chatlivo ${plan.name}${addon ? ` + ${addon.name}` : ""} (${plan.billing_cycle})`,
        returnUrl,
        test,
        lineItems: [
          {
            plan: {
              appRecurringPricingDetails: {
                price: { amount: price, currencyCode: "USD" },
                ...offerDiscount(plan, Boolean(addon)),
                interval:
                  plan.billing_cycle === "yearly" ? "ANNUAL" : "EVERY_30_DAYS",
              },
            },
          },
        ],
      },
    },
  );
  const result = (await response.json()).data?.appSubscriptionCreate;
  const subscriptionId = result?.appSubscription?.id;

  if (!result?.confirmationUrl || !subscriptionId || result.userErrors?.length) {
    console.error(
      `Charge creation failed for ${session.shop}:`,
      JSON.stringify(result?.userErrors ?? []),
    );
    return { error: "We couldn't start the subscription. Please try again." };
  }

  // The backend remembers which plan this charge is for. Nothing is granted
  // until Shopify reports it ACTIVE.
  const recorded = await backendJson("/shopify/billing/pending", {
    shop_domain: session.shop,
    plan_id: plan.id,
    shopify_subscription_id: subscriptionId,
    // Lets chatlivo.com send the merchant back to an unfinished approval
    confirmation_url: result.confirmationUrl,
    with_ai_addon: Boolean(addon),
  }).catch(() => ({ ok: false }));
  if (!recorded.ok) {
    return { error: "We couldn't start the subscription. Please try again." };
  }

  recentCharges.set(recentKey, { url: result.confirmationUrl, at: Date.now() });
  // Keep the map small: drop entries past the window
  for (const [key, value] of recentCharges) {
    if (Date.now() - value.at >= RECENT_CHARGE_MS) recentCharges.delete(key);
  }

  return { confirmationUrl: result.confirmationUrl };
}

// Cancels the app's live charge(s) at Shopify and reports the result. The
// backend's subscription id is the fallback when Shopify's list of active
// charges is empty or cannot be read, so a paid plan can always be cancelled.
export async function cancelCharges({ admin, session }: AdminContext) {
  const failed = {
    error: "We couldn't cancel the subscription. Please try again.",
  };

  let ids: string[] = [];
  try {
    ids = (await getActiveCharges(admin))
      .filter((c) => c.status === "ACTIVE")
      .map((c) => c.id);
  } catch (error) {
    console.error(
      `Charge check failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (!ids.length) {
    const id = (await getBillingState(session.shop))?.shopify_subscription_id;
    if (id) ids = [id];
  }
  if (!ids.length) {
    return { error: "We couldn't find an active subscription to cancel." };
  }

  for (const id of ids) {
    try {
      const response = await admin.graphql(
        `#graphql
        mutation CancelCharge($id: ID!) {
          appSubscriptionCancel(id: $id) {
            appSubscription { id status }
            userErrors { message }
          }
        }`,
        { variables: { id } },
      );
      const result = (await response.json()).data?.appSubscriptionCancel;
      if (!result?.appSubscription || result.userErrors?.length) {
        console.error(
          `Charge cancel failed for ${session.shop}:`,
          JSON.stringify(result?.userErrors ?? []),
        );
        return failed;
      }
    } catch (error) {
      console.error(
        `Charge cancel failed for ${session.shop}:`,
        error instanceof Error ? error.message : String(error),
      );
      return failed;
    }
    await reportCharge(session.shop, {
      id,
      name: "",
      status: "CANCELLED",
      currentPeriodEnd: null,
      test: false,
    });
  }
  return { error: null };
}
