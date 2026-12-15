import type { ActionFunctionArgs } from "react-router";
import { chatlivoBackendFetch } from "../services/chatlivoBackend.server";
import { verifyWebhook } from "../services/webhookAuth.server";

// app_subscriptions/update: a charge was approved, declined, frozen or
// cancelled. The signed payload carries the charge's id and status.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload } = await verifyWebhook(request);
  const subscription = (
    payload as {
      app_subscription?: { admin_graphql_api_id?: string; status?: string };
    }
  ).app_subscription;

  if (!subscription?.admin_graphql_api_id || !subscription.status) {
    return new Response();
  }

  try {
    const response = await chatlivoBackendFetch(
      "/shopify/billing/status",
      {
        shop_domain: shop,
        shopify_subscription_id: subscription.admin_graphql_api_id,
        status: subscription.status.toUpperCase(),
      },
      { timeoutMs: 4000 },
    );
    // Let Shopify retry when the backend failed
    if (response.status >= 500) return new Response(undefined, { status: 503 });
  } catch (error) {
    console.warn(
      `Billing webhook not delivered for ${shop}:`,
      error instanceof Error ? error.message : String(error),
    );
    return new Response(undefined, { status: 503 });
  }

  return new Response();
};
