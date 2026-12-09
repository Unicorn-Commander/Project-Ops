import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import { clientSignupHeaders } from "./lib/client-signup-token";
import { imagesConfig } from "./lib/images-config";
import { frameAncestorsPolicy, parseLogoutFrameOrigins } from "./lib/logout-page";

// PO-LOGOUT-PAGE-1: the ops-center origins env. infrastructure/docker/
// docker-compose.yml (and docker-compose.selfhost.yml, which passes an empty
// value: self-host has no Ops-Center) wires NEXT_PUBLIC_OPS_CENTER_URL to the
// Ops-Center plan page for the no-workspace screen — the same env the suite
// uses to name its origins. It is a build-time variable (inlined by the
// frontend Dockerfile), so the frame allow-list is fixed per build.
function logoutFrameOrigins(): string[] {
  return parseLogoutFrameOrigins(process.env.NEXT_PUBLIC_OPS_CENTER_URL);
}

/**
 * PO-LOGOUT-PAGE-1: allow framing of /logout ONLY by the ops-center origins
 * above, so Keycloak's front-channel logout iframe works. When the env is
 * unset (self-host, dev) NO header is emitted — the page stays unframed by
 * default and the allow-list is never widened to a wildcard.
 */
function logoutHeaders(): Array<{
  source: string;
  headers: Array<{ key: string; value: string }>;
}> {
  const policy = frameAncestorsPolicy(logoutFrameOrigins());
  if (!policy) return [];
  return [
    {
      source: "/logout",
      headers: [
        { key: "Content-Security-Policy", value: policy },
        { key: "Cache-Control", value: "no-store" },
      ],
    },
  ];
}

const nextConfig: NextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  // PO157-R2-B3-1: pages that hold an invitation token send no Referer.
  async headers() {
    return [...clientSignupHeaders(), ...logoutHeaders()];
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
