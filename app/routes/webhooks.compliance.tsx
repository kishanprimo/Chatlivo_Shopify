import type { ActionFunctionArgs } from "react-router";
import { ShopifySession } from "../database/models";
import { chatlivoBackendFetch } from "../services/chatlivoBackend.server";
import { verifyWebhook } from "../services/webhookAuth.server";

// Mandatory GDPR compliance webhooks (customers/data_request,
// customers/redact, shop/redact). verifyWebhook checks the HMAC and throws a
// 401 response on a bad signature, as App Store review requires. It skips the
// offline-token refresh that authenticate.webhook does, which fails with a
// 500 for shops that have uninstalled (shop/redact always arrives after that).
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await verifyWebhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  // shop/redact arrives 48h after uninstall: drop anything left for the shop
  if (topic === "SHOP_REDACT") {
    try {
      await ShopifySession.destroy({
        where: {
          shop,
        },
      });
    } catch (error) {
      console.error(
        "Failed to delete sessions on shop/redact:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  try {
    // Shopify gives a webhook 5 seconds to answer before counting a failure
    const response = await chatlivoBackendFetch(
      "/shopify/compliance",
      { shop_domain: shop, topic, payload },
      { timeoutMs: 3000 },
    );

    if (!response.ok) {
      console.warn(
        "Backend compliance notification failed:",
        response.status,
      );
    }
  } catch (error) {
    console.warn("Could not reach backend compliance API:", error instanceof Error ? error.message : String(error));
  }

  // Always acknowledge: Shopify only needs a 200 once the HMAC is valid
  return new Response();
};
