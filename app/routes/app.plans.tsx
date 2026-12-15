import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import {
  cancelCharges,
  createCharge,
  getActiveCharges,
  getBillingState,
  reportCharge,
  type BillingPlan,
} from "../services/billing.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const context = await authenticate.admin(request);
  const { admin, session } = context;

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
  return {
    state,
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

function limit(value: number, unit: string) {
  return value < 0 ? `Unlimited ${unit}` : `${value} ${unit}`;
}

function PlanCard({
  plan,
  current,
  busy,
  onChoose,
}: {
  plan: BillingPlan;
  current: boolean;
  busy: boolean;
  onChoose: () => void;
}) {
  const per = plan.billing_cycle === "yearly" ? "year" : "month";
  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-heading>{plan.name}</s-heading>
          {current && <s-badge tone="success">Current plan</s-badge>}
        </s-stack>
        <s-text type="strong">
          ${plan.price} / {per}
        </s-text>
        <s-text color="subdued">{limit(plan.limits.agents, "agents")}</s-text>
        <s-text color="subdued">
          {limit(plan.limits.monthly_chat_visitors, "chat visitors / month")}
        </s-text>
        <s-text color="subdued">{limit(plan.limits.domains, "websites")}</s-text>
        <s-button
          variant={current ? "secondary" : "primary"}
          disabled={current || busy}
          loading={busy}
          onClick={onChoose}
        >
          {current ? "Current plan" : "Choose"}
        </s-button>
      </s-stack>
    </s-box>
  );
}

export default function Plans() {
  const { state, hasActiveCharge, frozen } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";

  if (!state) {
    return (
      <s-page heading="Chatlivo plans">
        <s-banner tone="critical" heading="We couldn't load the plans">
          Connect your store to Chatlivo first, or reload this page in a few
          minutes.
        </s-banner>
      </s-page>
    );
  }

  const currentId = state.current_plan?.id;

  return (
    <s-page heading="Chatlivo plans">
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
        {hasActiveCharge && (
          <s-button
            tone="critical"
            disabled={busy}
            onClick={() => fetcher.submit({ intent: "cancel" }, { method: "post" })}
          >
            Cancel paid plan
          </s-button>
        )}
      </s-section>
      <s-section heading="Choose a plan">
        {state.plans.length === 0 ? (
          <s-paragraph>No paid plans are available right now.</s-paragraph>
        ) : (
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
            {state.plans.map((plan) => (
              <PlanCard
                key={plan.id}
                plan={plan}
                current={plan.id === currentId}
                busy={busy}
                onChoose={() =>
                  fetcher.submit(
                    { intent: "subscribe", plan_id: String(plan.id) },
                    { method: "post" },
                  )
                }
              />
            ))}
          </s-grid>
        )}
      </s-section>
    </s-page>
  );
}
