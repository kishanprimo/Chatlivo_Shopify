import { useEffect, useRef } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import {
  cancelCharges,
  createCharge,
  getActiveCharges,
  getBillingState,
  reportCharge,
} from "../services/billing.server";

// Where a paid plan is bought for a store: the merchant picks the plan on
// chatlivo.com and lands here, then Shopify's own approval page charges them
// (Shopify Billing, requirement 1.2.1). Prices and limits come from the
// Chatlivo backend; the browser only ever names a plan id.

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const context = await authenticate.admin(request);
  const { admin, session } = context;
  const url = new URL(request.url);

  // Back from Shopify's approval page (or just opening the page): ask Shopify
  // what the charges are now and tell the backend, so the plan shown is
  // always the verified one.
  let charges: Awaited<ReturnType<typeof getActiveCharges>> = [];
  try {
    charges = await getActiveCharges(admin);
    for (const charge of charges) await reportCharge(session.shop, charge);
  } catch (error) {
    console.error(
      `Charge check failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
  }

  const state = await getBillingState(session.shop);
  const planId = Number(url.searchParams.get("plan"));
  const plan =
    Number.isInteger(planId) && planId > 0
      ? (state?.plans.find((p) => p.id === planId) ?? null)
      : null;

  return {
    state,
    plan,
    intent: url.searchParams.get("intent") === "cancel" ? "cancel" : "view",
    hasActiveCharge: charges.some((c) => c.status === "ACTIVE"),
    frozen: charges.some((c) => c.status === "FROZEN"),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const context = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "cancel") {
    const result = await cancelCharges(context);
    return { error: result.error };
  }

  const planId = Number(form.get("plan_id"));
  if (intent !== "subscribe" || !Number.isInteger(planId) || planId <= 0) {
    return { error: "Invalid request." };
  }

  // Shopify sends the merchant back here after they approve or decline
  const returnUrl = `https://${context.session.shop}/admin/apps/${process.env.SHOPIFY_API_KEY}/app/plans`;
  const result = await createCharge(context, planId, returnUrl);
  if (!result.confirmationUrl) return { error: result.error };

  // Shopify's confirmation page must open at the top of the admin
  return context.redirect(result.confirmationUrl, { target: "_top" });
};

export default function Plans() {
  const { state, plan, intent, hasActiveCharge, frozen } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const started = useRef(false);
  const shopify = useAppBridge();

  // Coming from chatlivo.com with a plan chosen: go straight to Shopify's
  // approval page (a POST, so a stray link never creates a charge by itself).
  // The POST must carry a session token, which App Bridge only adds once it
  // is ready: wait for the token first, or the action answers 401.
  const canSubscribe = Boolean(plan && plan.id !== state?.current_plan?.id);
  useEffect(() => {
    if (canSubscribe && plan && !started.current) {
      started.current = true;
      void shopify
        .idToken()
        .then(() =>
          fetcher.submit(
            { intent: "subscribe", plan_id: String(plan.id) },
            { method: "post" },
          ),
        );
    }
  }, [canSubscribe, plan, fetcher, shopify]);

  if (!state) {
    return (
      <s-page heading="Chatlivo subscription">
        <s-banner tone="critical" heading="We couldn't load your subscription">
          Connect your store to Chatlivo first, or reload this page in a few
          minutes.
        </s-banner>
      </s-page>
    );
  }

  const per = plan?.billing_cycle === "yearly" ? "year" : "month";

  return (
    <s-page heading="Chatlivo subscription">
      {fetcher.data?.error && (
        <s-banner tone="critical">{fetcher.data.error}</s-banner>
      )}
      {frozen && (
        <s-banner tone="warning" heading="Your subscription is on hold">
          Shopify could not collect your last charge. Your paid features stay
          off until the charge is paid in your Shopify billing settings.
        </s-banner>
      )}
      <s-section heading="Your plan">
        <s-paragraph>
          {state.current_plan
            ? `You are on the ${state.current_plan.name} plan.`
            : "You are on the Free plan."}{" "}
          Paid plans are billed by Shopify on your Shopify invoice, and you can
          cancel any time.
        </s-paragraph>
      </s-section>

      {plan && canSubscribe && (
        <s-section heading={`Subscribe to ${plan.name}`}>
          <s-stack gap="base">
            <s-paragraph>
              {`${plan.name}: $${plan.price} / ${per}, billed by Shopify. You are being taken to Shopify to approve it.`}
            </s-paragraph>
            <s-button
              variant="primary"
              disabled={busy}
              loading={busy}
              onClick={() =>
                fetcher.submit(
                  { intent: "subscribe", plan_id: String(plan.id) },
                  { method: "post" },
                )
              }
            >
              Continue to Shopify
            </s-button>
          </s-stack>
        </s-section>
      )}

      {(hasActiveCharge || intent === "cancel") && (
        <s-section heading="Cancel paid plan">
          <s-stack gap="base">
            <s-paragraph>
              Cancelling ends your paid plan and returns this workspace to the
              Free plan. Your widget stays on your store.
            </s-paragraph>
            <s-button
              tone="critical"
              disabled={busy || !hasActiveCharge}
              onClick={() =>
                fetcher.submit({ intent: "cancel" }, { method: "post" })
              }
            >
              Cancel paid plan
            </s-button>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
