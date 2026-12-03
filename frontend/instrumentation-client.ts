/**
 * Sentry / Glitchtip — browser-side initialisation.
 *
 * Loaded by Next.js for every client bundle. PO157-R4-P3-1: this was
 * sentry.client.config.ts, which only the Sentry webpack plugin injects;
 * under `next build --turbopack` it was never loaded. Next.js runs
 * instrumentation-client.ts itself with either bundler. Reports uncaught errors,
 * unhandled promise rejections, and any error boundary the app owns.
 * No-op when NEXT_PUBLIC_SENTRY_DSN is unset.
 */

import * as Sentry from "@sentry/nextjs";
import { sentryScrubHooks } from "./lib/sentry-scrub";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "production",
    release: process.env.NEXT_PUBLIC_SENTRY_RELEASE,
    // Browser tracing is off by default — Glitchtip supports it but the
    // payloads are heavy and we mostly care about errors here. Flip on
    // per-environment if we want flame charts for slow dashboard pages.
    tracesSampleRate: parseFloat(
      process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0",
    ),
    // Don't ship document.cookie / localStorage / form values — those
    // contain JWTs, names, project descriptions, etc.
    sendDefaultPii: false,
    // PO157-R3-P3-3: the signup page URL can hold an invitation token
    // (#token=..., or the old /auth/client-signup/<token> path) until the
    // page clears it; scrub it from every event and breadcrumb.
    ...sentryScrubHooks,
    // Ignore noise from extensions + intermittent network failures the
    // user can do nothing about.
    ignoreErrors: [
      "ResizeObserver loop limit exceeded",
      "ResizeObserver loop completed with undelivered notifications.",
      "Non-Error promise rejection captured",
      // Browser extensions inject these; not our bug.
      /chrome-extension:\/\//,
      /^moz-extension:\/\//,
    ],
  });
}

// PO-157-G-2: Next.js calls this on every router transition; Sentry records
// it as a breadcrumb so error events show the route path taken. No-op when
// Sentry was not initialised above. Sample rates and scrubbing untouched.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
