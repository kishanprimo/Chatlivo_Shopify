import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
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

  const intent = url.searchParams.get("intent") === "cancel" ? "cancel" : "view";
  // chatlivo.com sends ai=1 when the card total includes the Livo AI add-on
  const withAddon = url.searchParams.get("ai") === "1";

  // Coming from chatlivo.com with a plan chosen: create the charge and send
  // the merchant straight to Shopify's approval page. This is a page load, so
  // Shopify's own redirect out of the admin frame applies (a fetch POST cannot
  // leave the frame). The charge only exists once the merchant approves it.
  let subscribeError: string | null = null;
  if (
    plan &&
    intent !== "cancel" &&
    !(
      plan.id === state?.current_plan?.id &&
      (state?.current_ai_plan_id ?? null) ===
        (withAddon ? (plan.ai_addon?.id ?? null) : null)
    )
  ) {
    const returnUrl = `https://${session.shop}/admin/apps/${process.env.SHOPIFY_API_KEY}/app/plans`;
    const result = await createCharge(context, plan.id, returnUrl, withAddon);
    if (result.confirmationUrl) {
      return context.redirect(result.confirmationUrl, { target: "_top" });
    }
    subscribeError = result.error ?? "We couldn't start the subscription.";
  }

  return {
    state,
    plan,
    intent,
    subscribeError,
    // Shopify's list, or the charge the backend granted the plan from
    hasPaidCharge:
      charges.some((c) => c.status === "ACTIVE") ||
      Boolean(state?.shopify_subscription_id),
    frozen: charges.some((c) => c.status === "FROZEN"),
    // Where the merchant picks a plan; the charge is approved on Shopify
    plansUrl: `${import.meta.env.VITE_CHATLIVO_APP_URL}/settings/subscription-plans`,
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

  // Subscribing happens in the loader (see above): only cancelling is a POST
  return { error: "Invalid request." };
};

export default function Plans() {
  const { state, plan, intent, subscribeError, hasPaidCharge, frozen, plansUrl } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";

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
          {hasPaidCharge
            ? `You are on the ${state.current_plan?.name ?? "paid"} plan. It is billed by Shopify on your Shopify invoice, and you can cancel any time.`
            : state.current_plan
              ? `You are on the ${state.current_plan.name} plan. It is not billed by Shopify (for example a free trial), so there is no Shopify charge to cancel here.`
              : "You are on the Free plan. Paid plans are billed by Shopify on your Shopify invoice, and you can cancel any time."}
        </s-paragraph>
      </s-section>

      {!hasPaidCharge && (
        <s-section heading="Choose a paid plan">
          <s-stack gap="base">
            <s-paragraph>
              Pick a plan in Chatlivo. You then approve the charge on
              Shopify&apos;s own subscription page, and nothing is charged
              before you approve.
            </s-paragraph>
            <s-stack direction="inline">
              <s-button variant="primary" href={plansUrl} target="_blank">
                See plans in Chatlivo
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      {plan && subscribeError && (
        <s-section heading={`Subscribe to ${plan.name}`}>
          <s-stack gap="base">
            <s-banner tone="critical">{subscribeError}</s-banner>
            <s-paragraph>
              {`${plan.name}: $${plan.price} / ${per}, billed by Shopify.${
                plan.offer_discount_percent
                  ? ` ${plan.offer_discount_percent}% off the first ${per}.`
                  : ""
              }`}
            </s-paragraph>
            <s-button
              variant="primary"
              onClick={() => window.location.reload()}
            >
              Try again
            </s-button>
          </s-stack>
        </s-section>
      )}

      {(hasPaidCharge || intent === "cancel") && (
        <s-section heading="Cancel paid plan">
          <s-stack gap="base">
            <s-paragraph>
              Cancelling ends your paid plan and returns this workspace to the
              Free plan. Your widget stays on your store.
            </s-paragraph>
            <s-button
              tone="critical"
              disabled={busy || !hasPaidCharge}
              loading={busy}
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
