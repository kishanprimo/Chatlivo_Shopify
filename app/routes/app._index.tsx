import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useEffect } from "react";
import {
  isRouteErrorResponse,
  useFetcher,
  useLoaderData,
  useNavigate,
  useRevalidator,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { reconcilePaidPlan } from "../services/billing.server";
import {
  countProducts,
  searchProducts,
  type ProductSummary,
} from "../services/products.server";
import {
  chatlivoConnectUrl,
  claimConnectRedirect,
  getOnboarding,
} from "../services/onboarding.server";
import {
  isWidgetEmbedEnabled,
  WIDGET_EMBED_HANDLE,
} from "../services/theme.server";

// One line of the "Chatlivo on your store" card: title + status badge,
// explanation, optional action on the right
function StatusRow({
  title,
  badge,
  text,
  action,
}: {
  title: string;
  badge: React.ReactNode;
  text: string;
  action?: React.ReactNode;
}) {
  return (
    <s-stack direction="inline" gap="base" justifyContent="space-between" alignItems="center">
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text type="strong">{title}</s-text>
          {badge}
        </s-stack>
        <s-text color="subdued">{text}</s-text>
      </s-stack>
      {action}
    </s-stack>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <s-stack gap="small-200">
      <s-text color="subdued">{label}</s-text>
      <s-heading>{value}</s-heading>
    </s-stack>
  );
}

// "12 Nov 2026"; the same on server and browser
function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

// "today", "yesterday" or "on 12 Nov"
function formatSeen(iso: string) {
  const seen = new Date(iso);
  const days = Math.floor((Date.now() - seen.getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `on ${seen.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const context = await authenticate.admin(request);
  const { session } = context;

  let onboarding = await getOnboarding(context);

  // The plan shown here comes from the backend. A paid plan that Shopify no
  // longer lists (reinstall, missed uninstall webhook, cancelled in Shopify
  // admin) is checked with Shopify first, so Home never keeps showing it.
  if (onboarding.action === "login" && (await reconcilePaidPlan(context))) {
    onboarding = await getOnboarding(context);
  }

  // Not connected yet: right after install go straight to chatlivo.com (as
  // Tidio does), where the merchant logs in or registers; that connects this
  // store and sends them back here. Later opens stay in admin.
  let connectUrl: string | null = null;
  if (onboarding.action === "choose") {
    connectUrl = await chatlivoConnectUrl(context);
    if (!connectUrl) onboarding.action = "error";
    // Page loads only: a data request (it carries the session token in a
    // header) cannot leave the admin frame, so it gets the page instead
    else if (
      !request.headers.has("authorization") &&
      (await claimConnectRedirect(context))
    ) {
      return context.redirect(connectUrl, { target: "_top" });
    }
  }

  // The store's catalog, which agents share in chats from the Chatlivo inbox,
  // and whether the app embed is on in the live theme (setup step 2)
  let products: { count: number; items: ProductSummary[] } | null = null;
  let embedEnabled: boolean | null = null;
  if (onboarding.action === "login") {
    const [productsResult, embedResult] = await Promise.allSettled([
      Promise.all([
        countProducts(context.admin),
        searchProducts(context.admin, "", 5, session.shop),
      ]),
      isWidgetEmbedEnabled(context.admin),
    ]);

    if (productsResult.status === "fulfilled") {
      const [count, items] = productsResult.value;
      products = { count, items };
    } else {
      console.error(
        `Product preview failed for ${session.shop}:`,
        productsResult.reason instanceof Error
          ? productsResult.reason.message
          : String(productsResult.reason),
      );
    }
    if (embedResult.status === "fulfilled") embedEnabled = embedResult.value;
  }

  return {
    status: onboarding.action ?? "error",
    workspaceName: onboarding.organization?.name ?? null,
    storeUrl: `https://${session.shop}`,
    // true/false from the live theme; null when it could not be read
    embedEnabled,
    connectUrl,
    products,
    overview: onboarding.overview ?? null,
    dashboardUrl: `${import.meta.env.VITE_CHATLIVO_APP_URL}/dashboard`,
    // Last time the storefront loaded the widget via the theme embed (from
    // chatlivo-api; null when not seen in the last 30 days)
    widgetSeenAt: onboarding.widget_last_seen_at ?? null,
    // shopify:// links are handled by App Bridge and stay inside admin
    themeEditorUrl: `shopify://admin/themes/current/editor?context=apps&activateAppId=${process.env.SHOPIFY_API_KEY}/${WIDGET_EMBED_HANDLE}`,
  };
};

const CONNECT_ERROR = "We couldn't connect your store right now. Please try again.";

// Connected store, "Connect existing Chatlivo account": one-time link to the
// chatlivo.com connect page for another account (confirmed there)
export const action = async ({ request }: ActionFunctionArgs) => {
  const context = await authenticate.admin(request);

  const connectUrl = await chatlivoConnectUrl(context);
  return connectUrl
    ? { error: null, connectUrl }
    : { error: CONNECT_ERROR, connectUrl: null };
};

export default function AppIndex() {
  const {
    status,
    workspaceName,
    storeUrl,
    embedEnabled,
    connectUrl,
    themeEditorUrl,
    products,
    widgetSeenAt,
    overview,
    dashboardUrl,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  // Free has no Livo AI Agent: it comes with every paid plan, so say that
  // instead of a bare "Not included" next to plan cards that include it
  const onFreePlan = !overview?.plan_name || overview.plan_name === "Free";
  // In-app links go through the router: a plain href would load the page
  // outside the admin frame, where the app cannot sign the merchant in
  const navigate = useNavigate();

  // Back from the theme editor, the store or chatlivo.com: re-check the
  // setup steps so their status updates without a reload
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && revalidator.state === "idle") {
        revalidator.revalidate();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submitting = fetcher.state !== "idle";

  const errorBanner = fetcher.data?.error && (
    <s-banner tone="critical">{fetcher.data.error}</s-banner>
  );

  const connectExisting = (
    <ConnectExisting
      connectUrl={fetcher.data?.connectUrl}
      submitting={submitting}
      disabled={submitting}
      onConnect={() => fetcher.submit({}, { method: "post" })}
    />
  );

  if (status === "login") {
    // Step 2 uses the live theme when it can be read, otherwise the
    // storefront heartbeat (the widget only loads when the embed is on)
    const embedOn =
      embedEnabled === true || (embedEnabled === null && Boolean(widgetSeenAt));
    const liveOnStore = Boolean(widgetSeenAt);
    const doneBadge = <s-badge tone="success">Done</s-badge>;

    return (
      <s-page heading="Chatlivo">
        <s-button
          slot="primary-action"
          variant="primary"
          href={dashboardUrl}
          target="_blank"
        >
          Open Chatlivo panel
        </s-button>
        {errorBanner}
        {!embedOn && (
          <s-banner tone="warning" heading="Chat widget is not live yet">
            Turn on the Chatlivo app embed in your theme and click Save, so
            shoppers can see the chat on your store.
          </s-banner>
        )}
        <s-section heading="Chatlivo on your store">
          <s-stack gap="base">
            <StatusRow
              title="1. Connect your Chatlivo account"
              badge={doneBadge}
              text={
                workspaceName
                  ? `Connected to the Chatlivo workspace "${workspaceName}".`
                  : "This store is connected to your Chatlivo account."
              }
            />

            <s-divider />

            <StatusRow
              title="2. Turn on Chatlivo in your theme"
              badge={
                embedOn ? doneBadge : <s-badge tone="warning">Off</s-badge>
              }
              text={
                embedOn
                  ? "The Chatlivo app embed is on in your live theme."
                  : "Click the button: the theme editor opens with Chatlivo switched on. Click Save there, then come back here."
              }
              action={
                <s-button
                  variant={embedOn ? "secondary" : "primary"}
                  href={themeEditorUrl}
                  target="_top"
                >
                  {embedOn ? "Open theme editor" : "Turn on in theme editor"}
                </s-button>
              }
            />

            <s-divider />

            <StatusRow
              title="3. Check your live store"
              badge={
                liveOnStore ? (
                  <s-badge tone="success">Widget detected</s-badge>
                ) : (
                  <s-badge>To do</s-badge>
                )
              }
              text={
                liveOnStore
                  ? `The chat widget last loaded on your store ${formatSeen(widgetSeenAt!)}. Shoppers can chat with you from every page.`
                  : "Open your store and wait a moment: the chat button appears in the corner. Send a test message and it arrives in your Chatlivo inbox."
              }
              action={
                <s-button href={storeUrl} target="_blank">
                  Open store
                </s-button>
              }
            />
          </s-stack>
        </s-section>

        {overview && (
          <s-section heading="AI agent and plan">
            <s-stack gap="base">
              <StatusRow
                title="Livo AI agent"
                badge={
                  overview.ai_active ? (
                    <s-badge tone="success">Active</s-badge>
                  ) : (
                    <s-badge>Off</s-badge>
                  )
                }
                text={
                  overview.ai_active
                    ? "Livo AI answers your shoppers’ questions."
                    : "Set up Livo AI in Chatlivo to answer shoppers automatically."
                }
                action={
                  <s-button href={dashboardUrl.replace(/dashboard$/, "livo-ai")} target="_blank">
                    Open in Chatlivo
                  </s-button>
                }
              />
              <s-divider />
              <StatusRow
                title="Livo AI plan"
                badge={
                  overview.ai_plan ? (
                    <s-badge tone="info">
                      {overview.ai_plan.trial
                        ? "Free trial"
                        : (overview.ai_plan.name ?? "Active")}
                    </s-badge>
                  ) : onFreePlan ? (
                    <s-badge>Not on Free</s-badge>
                  ) : (
                    <s-badge>Not included</s-badge>
                  )
                }
                text={
                  overview.ai_plan
                    ? `${overview.ai_plan.used_percent}% of your AI usage is used${
                        overview.ai_plan.period_end
                          ? `. This period ends ${formatDate(overview.ai_plan.period_end)}.`
                          : "."
                      }`
                    : onFreePlan
                      ? "The Livo AI Agent comes with every paid plan. Choose one in Manage plan."
                      : "Your workspace has no Livo AI plan."
                }
              />
              <s-divider />
              <StatusRow
                title="Your plan"
                badge={<s-badge tone="info">{overview.plan_name ?? "Free"}</s-badge>}
                text={
                  overview.plan_trial_ends_at
                    ? `Free trial, ends ${formatDate(overview.plan_trial_ends_at)}. Not billed by Shopify. Paid plans are billed by Shopify.`
                    : "Paid plans are billed by Shopify."
                }
                action={
                  <s-button onClick={() => navigate("/app/plans")}>
                    Manage plan
                  </s-button>
                }
              />
            </s-stack>
          </s-section>
        )}

        {overview && (
          <s-section heading={`Customer service, last ${overview.days} days`}>
            <s-stack direction="inline" gap="large">
              <Metric label="Conversations" value={overview.chats} />
              <Metric label="Handled with Livo AI" value={overview.ai_chats} />
              <Metric
                label="Questions waiting for an answer"
                value={overview.unanswered_questions}
              />
            </s-stack>
          </s-section>
        )}

        {products && (
          <s-section heading="Products in chat">
            <s-paragraph>
              {products.count === 1
                ? "1 active product"
                : `${products.count} active products`}{" "}
              from your store can be shared with shoppers. In the Chatlivo
              inbox, click the product button in a chat, search, and send the
              product with its price and link.
            </s-paragraph>
            {products.items.length > 0 ? (
              <s-stack gap="small-200">
                {products.items.map((product) => (
                  <s-stack
                    key={product.id}
                    direction="inline"
                    gap="base"
                    alignItems="center"
                  >
                    {product.image && (
                      <s-thumbnail
                        src={product.image}
                        alt={product.title}
                        size="small"
                      />
                    )}
                    <s-text>{product.title}</s-text>
                    <s-text color="subdued">
                      {product.price} {product.currency}
                    </s-text>
                    {!product.available && (
                      <s-badge tone="warning">Out of stock</s-badge>
                    )}
                  </s-stack>
                ))}
              </s-stack>
            ) : (
              <s-paragraph>
                Add products in Shopify and they appear here.
              </s-paragraph>
            )}
          </s-section>
        )}

        <s-section heading="Next steps">
          <s-paragraph>
            Reply to shoppers by logging in to your Chatlivo account on
            chatlivo.com or in the Chatlivo mobile app. There you can also set
            up AI answers, business hours and the look of your chat widget.
          </s-paragraph>
        </s-section>

        {connectExisting}
      </s-page>
    );
  }

  // Installed but not connected yet: the same page layout, with what is
  // missing and a button to chatlivo.com (log in or register there)
  if (status === "choose" && connectUrl) {
    const connectButton = (
      <s-button variant="primary" href={connectUrl} target="_top">
        Connect to Chatlivo
      </s-button>
    );

    return (
      <s-page heading="Chatlivo">
        <s-banner tone="critical" heading="Your store is not connected to Chatlivo">
          <s-stack gap="base">
            <s-paragraph>
              The app is installed, but the chat does not show on your store
              yet. Log in to your Chatlivo account or create one for free; you
              come back here once the store is connected.
            </s-paragraph>
            <s-stack direction="inline">{connectButton}</s-stack>
          </s-stack>
        </s-banner>

        <s-section heading="Chatlivo on your store">
          <s-stack gap="base">
            <StatusRow
              title="Chatlivo account"
              badge={<s-badge tone="warning">Not connected</s-badge>}
              text="Connect your store to start chatting with shoppers."
            />
            <s-divider />
            <StatusRow
              title="Chat widget"
              badge={<s-badge tone="warning">Not detected</s-badge>}
              text="After connecting, turn on the Chatlivo app embed in your theme."
            />
            <s-divider />
            <StatusRow
              title="Livo AI agent"
              badge={<s-badge>Off</s-badge>}
              text="Set up Livo AI in Chatlivo to answer shoppers automatically."
            />
          </s-stack>
        </s-section>

        <s-section heading="Customer service">
          <s-paragraph>
            No conversations yet. They appear here after your store is
            connected.
          </s-paragraph>
        </s-section>

        <s-section heading="Troubleshooting">
          <s-paragraph>
            Already connected and still seeing this page? Reload it, or connect
            your store again.
          </s-paragraph>
          {connectButton}
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading="Chatlivo">
      <s-banner tone="critical" heading="We couldn't reach Chatlivo">
        Please reload this page in a few minutes or contact Chatlivo support.
      </s-banner>
    </s-page>
  );
}

// Move a connected store to another Chatlivo account: the store admin starts
// it here, a logged-in Chatlivo owner/admin confirms it on chatlivo.com
function ConnectExisting({
  connectUrl,
  submitting,
  disabled,
  onConnect,
}: {
  connectUrl: string | null | undefined;
  submitting: boolean;
  disabled: boolean;
  onConnect: () => void;
}) {
  return (
    <s-section heading="Troubleshooting">
      <s-paragraph>
        If something is wrong with the connection, or you want to move this
        store to another Chatlivo account, reconnect: log in on chatlivo.com
        and confirm this store.
      </s-paragraph>
      {connectUrl ? (
        <s-stack gap="base">
          <s-button variant="primary" href={connectUrl} target="_top">
            Open Chatlivo to confirm
          </s-button>
          <s-paragraph>
            Chatlivo brings you back here once the store is connected.
          </s-paragraph>
        </s-stack>
      ) : (
        <s-button onClick={onConnect} loading={submitting} disabled={disabled}>
          Reconnect store
        </s-button>
      )}
    </s-section>
  );
}

// Thrown Shopify auth responses need boundary.error; anything else gets a
// message inside admin instead of React Router's blank "Application Error"
export function ErrorBoundary() {
  const error = useRouteError();
  if (isRouteErrorResponse(error)) return boundary.error(error);

  console.error(error);
  return (
    <s-page heading="Chatlivo">
      <s-banner tone="critical" heading="Something went wrong">
        Please reload this page. If it keeps happening, contact Chatlivo
        support.
      </s-banner>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
