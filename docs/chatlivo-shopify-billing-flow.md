# Chatlivo on Shopify: install → connect → plan → Shopify approval → return

Written 15 Dec 2026 from the code on `main` (plus the `fix/plans-wait-for-app-bridge`
branch) and a browser run on the dev store azelab.myshopify.com.
Modelled on Tidio's flow (see `tidio-shopify-full-flow (1).md`).

**Rule (App Store 1.2.1):** the only place money is taken for a Shopify store is
Shopify's own "Approve subscription" page. chatlivo.com shows plans but never takes a card
for a workspace linked to a Shopify store (Razorpay is refused with 409 `SHOPIFY_BILLING_REQUIRED`).

Status legend: **[seen]** observed in the browser run, **[code]** read from the code
and not run end to end, **[not verified]**.

---

## Phase 1: Install from Shopify

1. Merchant installs the app (App Store or install link). Shopify shows its permission
   screen `/app/grant` (read staff data, read store data). **[seen]**
2. Shopify opens the app at `admin.shopify.com/store/<shop>/apps/chatlivo-chat/app`
   (handle set in `shopify.app.primocys.toml`). Sidebar name: "Chatlivo ‑ Live Chat & AI". **[seen]**
3. First screen "Welcome to Chatlivo": "Connect your store to Chatlivo" with **Continue to Chatlivo**.
   No price and no plan is shown here. **[seen]**

## Phase 2: Connect on chatlivo.com (free)

4. **Continue to Chatlivo** → the app asks the API for a one-time token
   (`/shopify/connect-token`, valid 1 hour) and opens
   `chatlivo.com/shopify/connect/?token=…`. **[seen]**
5. Logged out: the merchant logs in or registers (a new account starts on the Free plan).
   Logged in: "Connect <shop> to this Chatlivo account?" → **Connect store**. **[seen]**
6. Back in Shopify the app shows the setup checklist: account connected, app embed on in the
   theme, widget detected, product list. **[seen]**
7. The workspace is now linked to the store. From here Razorpay checkout is refused for it
   and paid plans go through Shopify. **[code]**

## Phase 3: Plans on chatlivo.com

8. Settings → Subscription plans. A notice at the top says the workspace is connected to a
   Shopify store, that paid plans are billed through Shopify, with a link
   "Manage or cancel in Shopify". Plans are shown in USD (the currency Shopify charges). **[seen]**
9. The 7-day trial is allowed for these workspaces (no card). After the trial the
   workspace falls back to Free; the widget stays on the store. **[code]**

## Phase 4: "Checkout" → redirect to the Shopify app (this is the new step)

10. The merchant clicks **Activate / Upgrade** on a paid plan card
    (`PricingCard.tsx`, Chat-Saas). Because the workspace has a Shopify store, the card does
    not open the Razorpay activate page. It sends the browser to the Chatlivo app inside
    the store's admin:

    `https://admin.shopify.com/store/<shop>/apps/chatlivo-chat/app/plans?plan=<planId>`

    **[seen]** (landed on `/apps/chatlivo-chat/app/plans?plan=10`).
11. Shopify loads the app's `/app/plans` route. The loader (`app.plans.tsx`):
    - authenticates the merchant (session token),
    - asks Shopify for the store's current app charges and reports them to the API,
    - asks the API for the plan list and picks the plan with `planId`. **[code]**
12. If the plan is not the current one, the same loader creates the charge (`createCharge`,
    `billing.server.ts`) while the page is loading:
    - reads price and interval from the API (the browser only names a plan id),
    - creates the charge with `appSubscriptionCreate` (development stores get test charges),
    - tells the API which plan the charge is for (`/shopify/billing/pending`, grants nothing yet). **[code]**
13. The loader redirects the top window to Shopify's `confirmationUrl`. If the charge cannot
    be created, the page shows the error with **Try again**. Opening the link alone creates only
    a *pending* charge, which gives nothing until the merchant approves it. **[code]**

**Earlier runs ended in a white page "401 Unauthorized"** on
`/apps/chatlivo-chat/app/plans?plan=10`: the page then started the subscribe request as an
automatic POST. Waiting for the App Bridge session token did not help. **[seen]**
Likely cause (not confirmed, server logs not read): a fetch POST could not take the merchant
out of the admin frame to Shopify's page. Steps 12-13 now redirect during the page load.
**[not verified]**

## Phase 5: Shopify "Approve subscription"

14. Shopify's page `…/charges/<id>/RecurringApplicationCharge/confirm_recurring_application_charge`
    shows the app name, the plan name and price, and **Approve**. Tidio's page looks the same
    (plan, price, spending limit, "Add payment method"). **[seen on Tidio, not yet on Chatlivo]**
15. **Approve** → Shopify marks the charge ACTIVE and sends the merchant to the `returnUrl`.
    **Cancel** or **Decline** → the charge stays pending/declined and nothing is granted. **[code]**

## Phase 6: Return to the app and the plan switches on

16. `returnUrl` = `…/apps/chatlivo-chat/app/plans` (no plan in the URL). The loader asks Shopify for the
    charges again; for each one it calls the API `/shopify/billing/status` with the status
    Shopify reported. **[code]**
17. The API (`applyShopifyStatus`):
    - ACTIVE: the pending row becomes active, the organization's plan becomes the paid plan, older
      live rows become "upgraded", an old Razorpay subscription is cancelled so no one pays twice;
    - FROZEN: paid features pause; DECLINED / EXPIRED / CANCELLED: back to Free. **[code]**
18. The `app_subscriptions/update` webhook sends the same status to the API as a backup if the
    merchant never returns to the app. **[code]**
19. The page shows "You are on the <plan> plan." with **Cancel paid plan**. **[code]**

## Phase 7: Cancel, uninstall

20. chatlivo.com plans page → "Manage or cancel in Shopify" → `…/app/plans?intent=cancel` → **Cancel paid plan**
    cancels the charge at Shopify and the workspace returns to Free. **[code]**
21. Uninstalling the app: Shopify cancels the charges, the `app/uninstalled` webhook unlinks the
    store and the API ends any Shopify subscription row and returns the workspace to Free. **[code]**

---

## Differences from Tidio

| | Tidio | Chatlivo |
|---|---|---|
| Where plans are chosen | tidio.com panel | chatlivo.com |
| Checkout hand-off | tidio.com `/panel/upgrade/checkout` → Shopify | chatlivo.com → Shopify admin `/app/plans?plan=…` → Shopify |
| Charge type | usage charge, $39 with a $78 spending limit | recurring monthly/yearly charge, no usage cap |
| Payment page | Shopify "Approve subscription" | Shopify "Approve subscription" |
| Free plan after cancel | yes | yes, widget stays |

## Open items

- Confirm the 401 on `/app/plans` is fixed after deploying the branch; read `pm2 logs shopify-chatlivo` if not.
- Run the rest: approval page (test charge on the dev store), Approve, return, plan = Pro, cancel, uninstall.
- Decide whether to show the full price before the redirect (Tidio's checklist says to state the amount
  first); the plans page on chatlivo.com already shows it.
- Currency: chatlivo.com plan cards must show the same USD price Shopify will charge.
