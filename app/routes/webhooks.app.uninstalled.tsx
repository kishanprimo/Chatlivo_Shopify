import type { ActionFunctionArgs } from "react-router";
import { ShopifySession } from "../database/models";
import { chatlivoBackendFetch } from "../services/chatlivoBackend.server";
import { verifyWebhook } from "../services/webhookAuth.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // Not authenticate.webhook(): it tries to refresh the expired offline token
  // of the now-uninstalled shop and returns a 500 (see webhookAuth.server.ts)
  const { shop, topic } = await verifyWebhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  try {
    await ShopifySession.destroy({
      where: {
        shop,
      },
    });
  } catch (error) {
    console.error(
      "Failed to delete sessions on uninstall:",
      error instanceof Error ? error.message : String(error),
    );
  }

  try {
    // Shopify gives a webhook 5 seconds to answer before counting a failure
    const response = await chatlivoBackendFetch(
      "/shopify/uninstall",
      { shop_domain: shop },
      { timeoutMs: 3000 },
    );

    if (!response.ok) {
      console.warn(
        "Backend uninstall notification failed:",
        response.status,
      );
    } else {
      console.log(`Backend notified of store uninstall: ${shop}`);
    }
  } catch (error) {
    console.warn("Could not reach backend uninstall API:", error instanceof Error ? error.message : String(error));
  }

  return new Response();
};
