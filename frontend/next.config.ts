import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import { clientSignupHeaders } from "./lib/client-signup-token";
import { appFrameHeaders } from "./lib/frame-policy";
import { imagesConfig } from "./lib/images-config";
import { frameAncestorsPolicy, logoutFrameOrigins } from "./lib/logout-page";

// PO-LOGOUT-PAGE-1: the two front-channel framers of /logout (Kit FINISHER-230
// ruling): the Ops-Center's own Signed Out page (OC-SIGNOUT-GUARD-1) and real
// Keycloak front-channel logout. NEXT_PUBLIC_OPS_CENTER_URL is the env the
// suite uses to name its origins (wired in infrastructure/docker/
// docker-compose.yml; docker-compose.selfhost.yml passes an empty value, and
// self-host has no Keycloak either). Both are build-time variables (inlined
// by the frontend Dockerfile), so the frame allow-list is fixed per build.
function logoutFrameOriginsEnv(): string[] {
  return logoutFrameOrigins(
    process.env.NEXT_PUBLIC_OPS_CENTER_URL,
    process.env.NEXT_PUBLIC_KEYCLOAK_URL,
  );
}

/**
 * PO-LOGOUT-PAGE-1: allow framing of /logout ONLY by the ops-center and
 * Keycloak origins above, so both front-channel logouts work. FAILS CLOSED
 * (Kit FINISHER-230 H2): when neither env yields an origin the header is
 * `frame-ancestors 'none'` — never no header, never a wildcard.
 */
function logoutHeaders(): Array<{
  source: string;
  headers: Array<{ key: string; value: string }>;
}> {
  return [
    {
      source: "/logout",
      headers: [
        {
          key: "Content-Security-Policy",
          value: frameAncestorsPolicy(logoutFrameOriginsEnv()),
        },
        { key: "Cache-Control", value: "no-store" },
      ],
    },
  ];
}

const nextConfig: NextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  // PO157-R2-B3-1: pages that hold an invitation token send no Referer.
  // PO-FRAME-1: anti-framing headers on every route except /logout (the
  // values and the /logout exclusion live in lib/frame-policy.ts); the
  // entry's source excludes /logout, so the #260 allow-list above stays
  // the only frame policy on that route.
  async headers() {
    return [...clientSignupHeaders(), ...logoutHeaders(), ...appFrameHeaders()];
  },
  images: imagesConfig,
};

// withSentryConfig wires up the Sentry webpack plugin (source-map upload
// when SENTRY_AUTH_TOKEN is set; silent otherwise) and the /monitoring
// tunnel that proxies browser POSTs through the same origin so ad-blockers
// don't kill error reports. Both are inert without env config.
//
// `sentryUrl` points the upload at our self-hosted Glitchtip instead of
// sentry.io. SENTRY_AUTH_TOKEN comes through the Dockerfile build ARG so
// the upload happens on `npm run build`. Without the token the plugin
// no-ops the upload step (no error, just minified frames in Glitchtip).
export default withSentryConfig(nextConfig, {
  org: "magic-unicorn",
  project: "project-ops-frontend",
  sentryUrl: process.env.SENTRY_URL || "https://glitchtip.example.com",
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  tunnelRoute: "/monitoring",
  disableLogger: true,
  // Without these the Sentry plugin can't find Next's hidden client maps
  // and the upload step is silently a no-op.
  widenClientFileUpload: true,
  sourcemaps: {
    // No-op the upload step entirely when we have no token, so dev
    // builds don't yell at us. With token set, upload + then drop the
    // .map files from the production bundle so the original TS isn't
    // exposed to whoever loads the deployed JS.
    disable: !process.env.SENTRY_AUTH_TOKEN,
    deleteSourcemapsAfterUpload: true,
  },
});
