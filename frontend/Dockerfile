# Multi-stage build for optimized production image
FROM node:20-alpine AS base

# Install dependencies only when needed
FROM base AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

# Copy package files
COPY package.json package-lock.json* ./
RUN npm ci

# Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Public env vars must be declared as ARG and re-exported as ENV so Next.js
# inlines them into the client bundle at build time.
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_AUTH_MODE
ARG NEXT_PUBLIC_KEYCLOAK_URL
ARG NEXT_PUBLIC_KEYCLOAK_REALM
ARG NEXT_PUBLIC_KEYCLOAK_CLIENT_ID
ARG NEXT_PUBLIC_SENTRY_DSN
ARG NEXT_PUBLIC_SENTRY_RELEASE
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT
# Per-environment public site config (frontend/lib/site.ts). All optional:
# unset = no canonical/metadataBase, no analytics, committed mcps.json hosts.
ARG NEXT_PUBLIC_SITE_URL
# Absolute https storefront sign-up URL for the login page's "Request an
# invitation" link (frontend/lib/invitation-link.ts). Empty = no link.
ARG NEXT_PUBLIC_STOREFRONT_SIGNUP_URL
ARG NEXT_PUBLIC_UMAMI_SCRIPT_URL
ARG NEXT_PUBLIC_UMAMI_WEBSITE_ID
# Origin of the Ops-Center plan page for the no-workspace screen's plan link
# (frontend/lib/no-workspace-access.ts). Empty = the screen shows no link.
ARG NEXT_PUBLIC_OPS_CENTER_URL
# Source-map upload to self-hosted Glitchtip. Build-time only; the token
# is *not* baked into the runtime image (it's a build ARG that ENV-leaks
# only into this stage's RUN npm run build, then drops). Without it the
# Sentry plugin silently skips upload — Glitchtip still gets events,
# stack frames just stay minified.
ARG SENTRY_AUTH_TOKEN
ARG SENTRY_URL
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ENV NEXT_PUBLIC_AUTH_MODE=${NEXT_PUBLIC_AUTH_MODE}
ENV NEXT_PUBLIC_KEYCLOAK_URL=${NEXT_PUBLIC_KEYCLOAK_URL}
ENV NEXT_PUBLIC_KEYCLOAK_REALM=${NEXT_PUBLIC_KEYCLOAK_REALM}
ENV NEXT_PUBLIC_KEYCLOAK_CLIENT_ID=${NEXT_PUBLIC_KEYCLOAK_CLIENT_ID}
ENV NEXT_PUBLIC_SENTRY_DSN=${NEXT_PUBLIC_SENTRY_DSN}
ENV NEXT_PUBLIC_SENTRY_RELEASE=${NEXT_PUBLIC_SENTRY_RELEASE}
ENV NEXT_PUBLIC_SENTRY_ENVIRONMENT=${NEXT_PUBLIC_SENTRY_ENVIRONMENT}
ENV NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
ENV NEXT_PUBLIC_STOREFRONT_SIGNUP_URL=${NEXT_PUBLIC_STOREFRONT_SIGNUP_URL}
ENV NEXT_PUBLIC_UMAMI_SCRIPT_URL=${NEXT_PUBLIC_UMAMI_SCRIPT_URL}
ENV NEXT_PUBLIC_UMAMI_WEBSITE_ID=${NEXT_PUBLIC_UMAMI_WEBSITE_ID}
ENV NEXT_PUBLIC_OPS_CENTER_URL=${NEXT_PUBLIC_OPS_CENTER_URL}
ENV SENTRY_AUTH_TOKEN=${SENTRY_AUTH_TOKEN}
ENV SENTRY_URL=${SENTRY_URL:-https://glitchtip.example.com}

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# Point the MCP discovery manifest at this environment's hosts, then build.
RUN node scripts/render-mcps-manifest.mjs
RUN npm run build

# Production image, copy all the files and run next
FROM base AS production
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy necessary files
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

# The app tree stays root-owned and read-only to the runtime user; only the
# Next cache (image optimisation, ISR) is writable. A chown of all of /app let
# a compromised server process plant files beside server.js (2026-10-25).
RUN mkdir -p .next/cache && chown -R nextjs:nodejs .next/cache

USER nextjs

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]
