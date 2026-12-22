import { useEffect } from "react";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteError,
} from "react-router";

export default function App() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
        />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// A client-side request inside the Shopify admin can come back as a thrown
// response (401 when the session token is missing or old, 200 when Shopify
// asks for a re-authorization or redirect). Left alone, React Router shows it
// as a bare "401 Unauthorized" or "200". A full page load goes through
// Shopify's normal sign-in, so the page is reloaded once; the sessionStorage
// guard stops a reload loop if it fails again.
const RELOAD_KEY = "chatlivo_error_reload_at";

function canReloadOnce() {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
    if (Date.now() - last < 15000) return false;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  return true;
}

export function ErrorBoundary() {
  const error = useRouteError();
  const reloadable =
    isRouteErrorResponse(error) &&
    (error.status === 200 || error.status === 401 || error.status === 410);

  useEffect(() => {
    if (reloadable && canReloadOnce()) window.location.reload();
  }, [reloadable]);

  if (!isRouteErrorResponse(error)) console.error(error);

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>Chatlivo</title>
      </head>
      <body>
        <div style={{ padding: 40, fontSize: 16, fontFamily: "Inter, sans-serif" }}>
          {reloadable
            ? "Reconnecting to Shopify…"
            : "Something went wrong loading Chatlivo. Please reload this page. If it keeps happening, contact Chatlivo support."}
          {reloadable && (
            <p>
              <a href="">Reload now</a>
            </p>
          )}
        </div>
        <Scripts />
      </body>
    </html>
  );
}
