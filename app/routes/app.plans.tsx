import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import {
  cancelCharges,
  createCharge,
  getActiveCharges,
  getBillingState,
  reconcileStaleCharge,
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
  // The app's plans page as a full page address. Choosing a plan opens it as a
  // page load in the top window: only a page load can send the merchant out of
  // the admin frame to Shopify's approval page (a client-side request cannot).
  const planPageUrl = `https://${session.shop}/admin/apps/${process.env.SHOPIFY_API_KEY}/app/plans`;

  // Back from Shopify's approval page (or just opening the page): ask Shopify
  // what the charges are now and tell the backend, so the plan shown is
  // always the verified one.
  let charges: Awaited<ReturnType<typeof getActiveCharges>> = [];
  let chargesRead = false;
  try {
    charges = await getActiveCharges(admin);
    chargesRead = true;
    for (const charge of charges) await reportCharge(session.shop, charge);
  } catch (error) {
    console.error(
      `Charge check failed for ${session.shop}:`,
      error instanceof Error ? error.message : String(error),
    );
  }

  let state = await getBillingState(session.shop);
  // A paid plan that Shopify no longer lists (reinstall, missed uninstall
  // webhook, cancelled in Shopify admin) is checked with Shopify and removed,
  // so "Pro" can never stay current without a live charge.
  if (
    chargesRead &&
    (await reconcileStaleCharge(
      admin,
      session.shop,
      charges,
      state?.shopify_subscription_id,
    ))
  ) {
    state = await getBillingState(session.shop);
  }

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
    const returnUrl = `${planPageUrl}?returned=1`;
    const result = await createCharge(context, plan.id, returnUrl, withAddon);
    if (result.confirmationUrl) {
      return context.redirect(result.confirmationUrl, { target: "_top" });
    }
    subscribeError = result.error ?? "We couldn't start the subscription.";
  }

  // Shopify sends the merchant back here whether they approved or declined
  const returned = url.searchParams.get("returned") === "1";
  const approvedNow = charges.some((c) => c.status === "ACTIVE");

  return {
    state,
    plan,
    intent,
    subscribeError,
    // Back from Shopify without an active charge: declined or left unapproved
    planPageUrl,
    notApproved: returned && chargesRead && !approvedNow,
    justApproved: returned && approvedNow,
    // Shopify's list, or the charge the backend granted the plan from
    hasPaidCharge:
      charges.some((c) => c.status === "ACTIVE") ||
      Boolean(state?.shopify_subscription_id),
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

  // Subscribing happens in the loader (see above): only cancelling is a POST
  return { error: "Invalid request." };
};

type PlanRow = NonNullable<
  Awaited<ReturnType<typeof getBillingState>>
>["plans"][number];

const endDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

// What the plan gives, so plans of one cycle can be told apart (Pro and
// Business share agents and websites and differ in tags)
const limitsText = (p: PlanRow) => {
  const l = p.limits;
  const parts = [
    `${l.agents} agents`,
    `${l.domains} website${l.domains === 1 ? "" : "s"}`,
  ];
  if (typeof l.tags === "number") {
    parts.push(l.tags < 0 ? "unlimited tags" : `${l.tags} tag${l.tags === 1 ? "" : "s"}`);
  }
  parts.push(
    l.monthly_chat_visitors < 0
      ? "unlimited chat visitors"
      : `${l.monthly_chat_visitors} chat visitors per month`,
  );
  return parts.join(", ");
};

// The Livo AI Agent is part of every paid plan: one Shopify charge for the
// plan plus the agent. Show both prices so the total and the offer read true.
const priceText = (p: PlanRow) => {
  const per = p.billing_cycle === "yearly" ? "year" : "month";
  if (!p.ai_addon) return `${money(p.price)} / ${per}`;
  const total = Math.round((p.price + p.ai_addon.price) * 100) / 100;
  return `${money(total)} / ${per} (${p.name} plan ${money(p.price)} + ${p.ai_addon.name} ${money(p.ai_addon.price)})`;
};

// The offer as Shopify's approval page will show it. Keep in step with
// offerDiscount in billing.server.ts: with the Livo AI Agent the discount is
// a fixed amount off the plan price only, so "50% off" the card total would
// promise more than the charge gives.
const offerText = (p: PlanRow) => {
  const percent = Number(p.offer_discount_percent) || 0;
  if (percent <= 0 || percent >= 100) return "";
  const per = p.billing_cycle === "yearly" ? "year" : "month";
  if (!p.ai_addon) return `Offer: ${percent}% off the first ${per}.`;
  const amount = Math.round(p.price * percent) / 100;
  return `Offer: ${money(amount)} off the first ${per} (${percent}% off the ${p.name} plan price). The ${p.ai_addon.name} price is not discounted.`;
};

export default function Plans() {
  const {
    state,
    plan,
    intent,
    subscribeError,
    notApproved,
    justApproved,
    planPageUrl,
    hasPaidCharge,
    frozen,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const [cycle, setCycle] = useState<"monthly" | "yearly">(
    state?.current_plan?.billing_cycle === "yearly" ? "yearly" : "monthly",
  );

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
  // The backend can report its own $0 Free plan as the current plan. That is
  // the Free plan here, not a paid plan to "downgrade" from or to compare
  // prices against.
  const current =
    state.current_plan && state.current_plan.price > 0
      ? state.current_plan
      : null;
  // A free trial of a paid plan is not a Shopify charge: no plan is "current"
  // while it runs, so every paid plan can be bought from here
  const trial = !hasPaidCharge ? (state.trial ?? null) : null;
  const onFree = !hasPaidCharge && !current;
  const isCurrent = (p: PlanRow) =>
    !trial &&
    current?.id === p.id && (state.current_ai_plan_id ?? null) === (p.ai_addon?.id ?? null);
  const label = (p: PlanRow) => {
    if (trial) return "Choose plan";
    // From Free every paid plan is an upgrade, monthly or yearly
    if (!current) return "Upgrade";
    if (current.billing_cycle !== p.billing_cycle) return "Choose plan";
    // The same plan with a different Livo AI add-on is not a price change
    if (current.id === p.id) return "Choose plan";
    return p.price > current.price ? "Upgrade" : "Downgrade";
  };
  const visible = state.plans.filter((p) => p.billing_cycle === cycle);

  return (
    <s-page heading="Chatlivo subscription">
      {fetcher.data?.error && (
        <s-banner tone="critical">{fetcher.data.error}</s-banner>
      )}
      {notApproved && (
        <s-banner tone="warning" heading="The subscription was not approved">
          Nothing was charged.{" "}
          {current
            ? `You are still on the ${current.name} plan.`
            : "You are still on the Free plan."}{" "}
          You can choose a plan again below.
        </s-banner>
      )}
      {justApproved && (
        <s-banner tone="success" heading="Subscription approved">
          Your plan is now {current?.name ?? "updated"}. The charge appears in
          your Shopify app charges.
        </s-banner>
      )}
      {frozen && (
        <s-banner tone="warning" heading="Your subscription is on hold">
          Shopify could not collect your last charge. Your paid features stay
          off until the charge is paid in your Shopify billing settings.
        </s-banner>
      )}
      <s-section heading="Your plan">
        <s-paragraph>
          {trial
            ? `You are on a free trial of the ${current?.name ?? "paid"} plan. The trial ends on ${endDate(trial.ends_at)} and is not billed by Shopify. Choose a plan below to keep paid features after the trial; you approve the charge on Shopify first, and the trial is replaced by your new plan.`
            : hasPaidCharge
            ? `You are on the ${current?.name ?? "paid"} plan. It is billed by Shopify on your Shopify invoice. You can change or cancel it below, any time.`
            : current
              ? `You are on the ${current.name} plan. It is not billed by Shopify (for example a free trial), so there is no Shopify charge to cancel here.`
              : "You are on the Free plan. Paid plans are billed by Shopify on your Shopify invoice. You can change or cancel any time."}
        </s-paragraph>
      </s-section>

      <s-section heading="Choose a plan">
        <s-stack gap="base">
          <s-paragraph>
            Pick a plan and approve the charge on Shopify&apos;s own
            subscription page. Nothing is charged before you approve. Changing
            plan replaces your current charge once you approve the new one.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-button
              variant={cycle === "monthly" ? "primary" : "secondary"}
              onClick={() => setCycle("monthly")}
            >
              Monthly
            </s-button>
            <s-button
              variant={cycle === "yearly" ? "primary" : "secondary"}
              onClick={() => setCycle("yearly")}
            >
              Yearly
            </s-button>
          </s-stack>

          <s-stack gap="base">
            <s-section heading="Free">
              <s-stack gap="small-200">
                <s-text>$0, 50 chat visitors per month, live chat widget.</s-text>
                {onFree ? (
                  <s-button disabled>Current plan</s-button>
                ) : (
                  <s-button
                    tone="critical"
                    disabled={busy || !hasPaidCharge}
                    loading={busy}
                    onClick={() =>
                      fetcher.submit({ intent: "cancel" }, { method: "post" })
                    }
                  >
                    Downgrade to Free
                  </s-button>
                )}
              </s-stack>
            </s-section>

            {visible.map((p) => {
              const ai = p.ai_addon ? "&ai=1" : "";
              return (
                <s-section key={p.id} heading={p.name}>
                  <s-stack gap="small-200">
                    <s-text>{priceText(p)}</s-text>
                    {offerText(p) && <s-text>{offerText(p)}</s-text>}
                    <s-text>
                      {`${limitsText(p)}${p.ai_addon ? `, ${p.ai_addon.name}` : ""}`}
                    </s-text>
                    <s-button
                      variant="primary"
                      disabled={isCurrent(p)}
                      onClick={() =>
                        window.open(`${planPageUrl}?plan=${p.id}${ai}`, "_top")
                      }
                    >
                      {isCurrent(p) ? "Current plan" : label(p)}
                    </s-button>
                  </s-stack>
                </s-section>
              );
            })}

          </s-stack>
        </s-stack>
      </s-section>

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
