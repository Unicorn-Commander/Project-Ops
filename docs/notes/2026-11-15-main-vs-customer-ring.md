# Notes: Project-Ops CUSTOMER ring vs main (2026-11-15, zen)

Measured by Kit 01:14 ET 11-15: the CUSTOMER (prod) ring runs
projectops-api-prod:release-fb911c1 and projectops-ui-prod:release-0fad430
(backend and frontend on DIFFERENT commits). Dogfood ring is 6f6af98 (PR #113 note).
Both release shas are present in origin/main history; fb911c1 (PR #74) is an
ancestor of 0fad430 (PR #87), so the backend release is older than the frontend release.

## (a) Merged PRs the backend release is missing (fb911c1..origin/main), 32 PRs

| PR | Title (short) | Files |
|----|---------------|-------|
| #75 | ORG-17: internal approvals bound to entity+version | backend/prisma/migrations/20261109160000_internal_approvals, prisma/schema.prisma, src/internal-approvals/* (controller, module, service, dto, spec), src/mcp/*, docs/internal-approvals.md |
| #77 | remove grain overlay, adopt shared surface tokens | frontend/app/* (pages, globals.css), components/*, public/surfaces.css |
| #78 | Onboarding P2: provisioning workspaces API behind a flag | backend/prisma/migrations/20261110104000_workspace_org_id, schema.prisma, src/provisioning/*, src/auth/*, src/common/workspace/*, src/config/env.validation.ts, .env.example |
| #79 | trust an allowlist of OIDC issuers, default unchanged | src/auth/auth.service.ts, strategies/jwt.strategy.ts, specs, .env.example, compose files, README |
| #80 | accept Brigade agent-actor bearers for read-only MCP (flag off) | src/auth/agent-actor.{policy,service}.ts, specs, src/mcp/{mcp.controller,mcp.service}.ts, env.validation, .env.example, docs/agent-actor-mcp-pilot.md |
| #81 | agent-actor verifier operator runbook | docs/agent-actor-verifier.md |
| #82 | OIDC issuer allowlist + agent-actor bearer doc | docs/ops/oidc-issuers.md |
| #83 | task comment RBAC tests | backend/tests/integration/tasks/task-comments-rbac.integration.test.ts, .github/workflows/ci.yml |
| #84 | task comment access rules doc | docs/security/task-comment-access.md, docs/README.md |
| #85 | signed-in visitors skip the marketing page | frontend/app/page.tsx, components/landing/authed-redirect.tsx, lib/landing-redirect.{ts,test.ts} |
| #86 | ?sso=1 starts SSO for a first-time visitor | frontend/app/auth/login/page.tsx, authed-redirect.tsx, lib/landing-redirect.* |
| #87 | deep link auto-starts SSO once (no extra sign-in screen) | frontend/app/auth/{login,sso-callback}/page.tsx, client-portal/layout.tsx, auth-provider, dashboard-layout, lib/api.ts, lib/login-redirect.* |
| #88 | deep links sign you in once doc | docs/user/deep-links.md |
| #89 | tests: safe return path + SSO window | frontend/lib/landing-redirect.test.ts |
| #90 | My tasks guide | docs/user/my-tasks.md |
| #91 | Triage guide | docs/user/triage.md |
| #92 | Kanban guide | docs/user/kanban.md |
| #93 | Schedule guide | docs/user/schedule.md |
| #94 | Projects guide | docs/user/projects.md |
| #95 | Time entries guide | docs/user/time-entries.md |
| #96 | Timesheets guide | docs/user/timesheets.md |
| #99 | Reports guide | docs/user/reports.md |
| #102 | Billing guide | docs/user/billing.md |
| #104 | mcps.json mcp_endpoint is the bare origin (404); origin + /api/v1/mcp | frontend/public/.well-known/mcps.json, scripts/render-mcps-manifest.mjs, lib/mcps-manifest.test.mjs |
| #105 | triage lists + GET /projects/:id follow project visibility | backend src/common/workspace/project-visibility.ts, projects.service, triage.{controller,service}, mcp.tools, integration tests, ci.yml |
| #106 | Triage page crashes when proposal has no alternatives | frontend/lib/triage-{api,normalize}.{ts}, test |
| #107 | flat neutral cards, ink-blue palette, project descriptions | frontend app/dashboard/{kanban,projects/[id]}, globals.css, components/project, lib/project-colors |
| #108 | workspace contract, complete token check, member removal revokes tokens | backend src/provisioning/* (jti-replay-store, service-jwt), src/auth/pat/pat.service.ts, workspaces.service, specs |
| #109 | board columns are a neutral tray, no coloured outline | frontend/app/dashboard/kanban/page.tsx |
| #110 | removal revokes only that workspace's tokens; pause and resume | backend src/auth/pat/pat.service.ts, common/workspace/membership.service, workspaces.{controller,service}, specs; frontend settings/workspaces-card.tsx, lib/workspaces-api.ts |
| #111 | installable from the browser (web app manifest) | frontend/app/manifest.ts, layout.tsx, lib/web-app-manifest.{ts,test.ts}, public/icon-{192,512}.png |
| #112 | Skills pilot LANE 6: verifier checks + one read tool + verifier audit | backend src/auth/agent-actor.{policy,service}.ts, agent-actor.spec, mcp/{mcp.service,mcp.tools,mcp-service-gating.spec}, public/.well-known/mcps.json |

## (a2) Merged PRs the frontend release is missing (0fad430..origin/main), 20 PRs

The same list from #88 to #112 (everything above the #87 line). The frontend
release already contains #75-#87 (internal-approvals backend not included, it is
backend-only; frontend changes in #77, #85, #86, #87 are in 0fad430).

## (b) Classification

(1) Prisma migration:
- #75 -> prisma/migrations/20261109160000_internal_approvals (InternalApproval records)
- #78 -> prisma/migrations/20261110104000_workspace_org_id (nullable unique Workspace.orgId)

(2) auth/RBAC/agent-actor/MCP:
- #79 (OIDC issuer allowlist), #80 (agent-actor bearers, flag off), #105 (project
  visibility on triage lists and project reads), #108 (provisioning workspace
  contract, service-JWT audience, member-removal token revocation),
  #110 (per-workspace token revocation scope, pause/resume members), #112
  (agent-actor verifier checks, one read tool, verifier audit).

(3) behind a flag (env var + default):
- #78: PROVISIONING_ENABLED=false (routes 404 while off); also SELF_SIGNUP_DISABLED=false
  kill switch; PROVISIONING_JWT_SECRET/PUBLIC_KEY/AUDIENCE/ISSUER support vars.
- #79: OIDC_TRUSTED_ISSUERS (unset = today's single-realm behavior),
  OIDC_ISSUER_AUDIENCES (optional JSON).
- #80: PROJECT_OPS_AGENT_ACTOR_ENABLED=false, plus required-to-enable
  PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID and PROJECT_OPS_AGENT_ACTOR_AGENTS.
- #108: reuses PROVISIONING_ENABLED (closes the Ops-Center contract behind it).
- No new env vars in #112.

(4) frontend only: #77, #85, #86, #87, #104, #106, #107, #109, #111.
#110 has a small frontend part (workspaces card + workspaces-api) on top of backend work.

(5) docs/tests only: #81, #82, #83, #84, #88, #89, #90, #91, #92, #93, #94, #95, #96, #99, #102.

## (c) Frontend ahead of backend?

No new API calls. The frontend changes between fb911c1 and 0fad430 are #77
(CSS), #85/#86/#87 (login/SSO redirect logic). Those call only endpoints the
backend at fb911c1 already serves (POST /auth/login, GET /auth/keycloak,
GET /auth/profile, GET /auth/pats, POST /auth/change-password, and the whole
existing REST surface). Every endpoint string in frontend at 0fad430
(/projects, /tasks, /time-entries, /client-portal/*, /auth/pats, ...) matches a
controller route at fb911c1. One pre-existing quirk, not a regression:
command-palette calls GET /tasks/me with a catch fallback to GET /tasks, and
/tasks/me does not exist at either sha.

Reverse finding worth flagging: the customer frontend at 0fad430 still ships
public/.well-known/mcps.json with mcp_endpoint = bare origin
(https://api.projectops.example.com), the 404 bug fixed in main by #104.
The MCP route itself exists at fb911c1 (/api/v1/mcp), so it is a manifest URL
bug on the deployed frontend, not a missing backend API.

## What a customer-ring release from main would carry

Migrations: 20261109160000_internal_approvals, 20261110104000_workspace_org_id
(both additive: new table / nullable unique column; no destructive SQL).

Env vars (all default-off / unchanged):
- PROVISIONING_ENABLED=false (+ PROVISIONING_JWT_SECRET/PUBLIC_KEY/AUDIENCE/ISSUER)
- SELF_SIGNUP_DISABLED=false
- OIDC_TRUSTED_ISSUERS, OIDC_ISSUER_AUDIENCES (optional, unset keeps single realm)
- PROJECT_OPS_AGENT_ACTOR_ENABLED=false (+ WORKSPACE_ID, AGENTS required to enable)

Risk paragraph: the split ring is the main hazard. The frontend release
(0fad430) is four backend PRs of auth/RBAC work ahead (behind on #78, #79, #80
server-side) while the backend release is 32 PRs behind main, missing the
internal-approvals API, the two migrations, the provisioning API, the
agent-actor pilot, and the #105/#108/#110 RBAC/token changes. Frontend and
backend route surfaces match today (no missing-API crash), so the ring works
as-is. A release from main closes that but must ship the two migrations
first, keep every new flag off for the customer ring (all default off, so the
safe path is to set nothing), and re-deploy the frontend too because the
0fad430 mcps.json advertises a dead mcp_endpoint (404), which blocks Brigade
skills against the customer ring until #104 lands. The member-removal
token-revocation change (#108/#110) is behavior customers will notice
(removal now revokes tokens) and should be called out in release notes.
