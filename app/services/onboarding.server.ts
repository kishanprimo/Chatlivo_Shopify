import type { authenticate } from "../shopify.server";
import { chatlivoBackendFetch } from "./chatlivoBackend.server";

export type AdminContext = Awaited<ReturnType<typeof authenticate.admin>>;

export type Onboarding = {
  action?: string;
  message?: string;
  token?: string;
  is_user_verified?: boolean;
  is_setup_complete?: boolean;
  organization_id?: number;
  chatbot_id?: number | null;
  widget_last_seen_at?: string | null;
  // "login" only: plan, AI agent and chat numbers of the workspace
  overview?: {
    days: number;
    plan_name: string | null;
    // When the plan's free trial ends, if one is running (older backends omit it)
    plan_trial_ends_at?: string | null;
    ai_active: boolean;
    // Livo AI token pool in force; null when the workspace has none
    ai_plan?: {
      name: string | null;
      trial: boolean;
      used_percent: number;
      period_end: string | null;
    } | null;
    chats: number;
    ai_chats: number;
    unanswered_questions: number;
  } | null;
  // "login" only: the connected Chatlivo workspace
  organization?: { name?: string | null } | null;
  // "choose" only: the store email already has a Chatlivo account
  existing_account?: boolean;
};

// Shop details + offline token, as the Chatlivo backend expects them
export async function getShopPayload({ admin, session }: AdminContext) {
  const shopResponse = await admin.graphql(`
    query GetShop {
      shop {
        id
        name
        email
        myshopifyDomain
        currencyCode
        timezoneAbbreviation
        shopOwnerName

        primaryDomain {
          host
        }

        billingAddress {
          country
        }

        plan {
          displayName
        }
      }
    }
  `);

  const shopResult = await shopResponse.json();
  const shop = shopResult.data.shop;

  return {
    shop,
    payload: {
      shop_domain: shop.myshopifyDomain,
      shop_name: shop.name,
      // Storefront domain shoppers see (custom domain, else myshopify.com)
      primary_domain: shop.primaryDomain?.host,
      email: shop.email,
      owner: shop.shopOwnerName,
      currency: shop.currencyCode,
      country: shop.billingAddress?.country,
      timezone: shop.timezoneAbbreviation,
      plan: shop.plan?.displayName,
      access_token: session.accessToken,
      scope: session.scope,
    },
  };
}

// This store's Chatlivo account ("login" with a one-time token when
// connected). A store that is not connected yet gets "choose": the merchant
// logs in to an existing Chatlivo account or creates one (as in Tidio).
// Never log the request or response: they carry the Shopify access token and
// a Chatlivo login token.
export async function getOnboarding(context: AdminContext): Promise<Onboarding> {
  const { session } = context;
  try {
    const { payload } = await getShopPayload(context);
    const backendResponse = await chatlivoBackendFetch(
      "/shopify/onboarding",
      payload,
    );

    const backendData = await backendResponse.json().catch(() => null);

    if (!backendResponse.ok || !backendData?.data) {
      console.error(
        `Chatlivo onboarding failed for ${session.shop}: status ${backendResponse.status}`,
      );
      return { action: "error" };
    }

    return backendData.data;
  } catch (error) {
    console.error(
      `Chatlivo onboarding request failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return { action: "error" };
  }
}

// chatlivo.com page that connects this store to the Chatlivo account the
// merchant logs in to or registers there (one-time token, valid 1 hour).
// Null when the token could not be created.
export async function chatlivoConnectUrl(
  context: AdminContext,
): Promise<string | null> {
  try {
    const { payload } = await getShopPayload(context);
    const response = await chatlivoBackendFetch(
      "/shopify/connect-token",
      payload,
    );
    const data = await response.json().catch(() => null);
    const token = data?.data?.token;

    if (!response.ok || !token) {
      console.error(
        `Chatlivo connect token failed for ${context.session.shop}: status ${response.status}`,
      );
      return null;
    }

    const params = new URLSearchParams({ token });
    return `${import.meta.env.VITE_CHATLIVO_APP_URL}/shopify/connect?${params.toString()}`;
  } catch (error) {
    console.error(
      `Chatlivo connect token request failed for ${context.session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

// One-time login link into the Chatlivo dashboard; "next" must be one of the
// paths the dashboard's /shopify-login page allowlists. Only this link leaves
// the server, never the raw onboarding response.
export function dashboardLoginUrl(
  onboarding: Onboarding,
  next?: "/dashboard" | "/settings/subscription-plans",
) {
  if (onboarding.action !== "login") return null;

  const params = new URLSearchParams({
    token: onboarding.token ?? "",
    verified: String(onboarding.is_user_verified),
    setup: String(onboarding.is_setup_complete),
    organization_id: String(onboarding.organization_id),
    chatbot_id: String(onboarding.chatbot_id ?? ""),
  });
  if (next) params.set("next", next);

  return `${import.meta.env.VITE_CHATLIVO_APP_URL}/shopify-login?${params.toString()}`;
}

// True only the first time it is asked after an install: the app sends a new,
// unconnected store to chatlivo.com once, then stays in Shopify admin. The
// flag is app data on the installation, so Shopify drops it on uninstall.
// False when it cannot be read or saved, so the merchant is never bounced
// on every open.
export async function claimConnectRedirect({
  admin,
  session,
}: AdminContext): Promise<boolean> {
  try {
    const response = await admin.graphql(`
      query ConnectRedirectFlag {
        currentAppInstallation {
          id
          metafield(namespace: "onboarding", key: "connect_redirected") {
            value
          }
        }
      }
    `);
    const installation = (await response.json()).data?.currentAppInstallation;
    if (!installation || installation.metafield) return false;

    const saved = await admin.graphql(
      `
        mutation SetConnectRedirectFlag($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            userErrors {
              field
              message
            }
          }
        }
      `,
      {
        variables: {
          metafields: [
            {
              ownerId: installation.id,
              namespace: "onboarding",
              key: "connect_redirected",
              type: "boolean",
              value: "true",
            },
          ],
        },
      },
    );
    const result = (await saved.json()).data?.metafieldsSet;
    return Boolean(result) && result.userErrors.length === 0;
  } catch (error) {
    console.error(
      `Connect redirect flag failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}
