# main vs the DOGFOOD ring, 2026-11-15 (release-6f6af98 baseline)

CORRECTION by Kit (FINISHER-32), 01:14 ET 2026-11-15: the brief called gpu-server 'prod'. It is the
DOGFOOD ring (projectops.example.com), which runs `projectops-api:release-6f6af98` and
`projectops-ui:release-6f6af98`, deployed around 20:xx ET on 2026-11-14. The CUSTOMER (prod) ring
on centerdeep was measured at the same time: `projectops-api-prod:release-fb911c1` (about 5 days
old) and `projectops-ui-prod:release-0fad430` (about 38 hours old). Read every 'prod' below as
'dogfood'. The customer ring delta (fb911c1 / 0fad430 to main) is NOT covered by this note.
This note was written with git only, against `origin/main` at `9d46261cca153b405d17d2591dd3068ac5eb3405`.

## Baseline check

`6f6af98` (full sha `6f6af983a9bebae72d445c2c4b5d61d286f2bb49`) IS in history.
It is merge commit of PR #111, "Make Project-Ops installable from the browser
(web app manifest)", merged 2026-11-15 01:01:41 UTC, which is 2026-11-14 20:01
ET. That lines up with the reported ~20:xx ET deploy. Baseline is valid.

## Merges since baseline

`git log --first-parent 6f6af98..origin/main` contains exactly one merge:

| PR | Title | Merged (UTC) |
|---|---|---|
| #112 | Skills pilot LANE 6 (Codex, codex-sol): Project-Ops verifier checks + one read tool + verifier audit (design #159 s4.6) (task cb7420fc) | 2026-11-15 04:19:08 |

Files touched by #112 (`git diff --stat 6f6af98..origin/main`, 7 files,
+248/-84):

| File | Delta |
|---|---|
| backend/src/auth/agent-actor.policy.ts | 19 |
| backend/src/auth/agent-actor.service.ts | 29 |
| backend/src/auth/agent-actor.spec.ts | 198 |
| backend/src/mcp/mcp-service-gating.spec.ts | 5 |
| backend/src/mcp/mcp.service.ts | 55 |
| backend/src/mcp/mcp.tools.ts | 17 |
| frontend/public/.well-known/mcps.json | 9 |

## Classification of #112

1. Prisma migration: NO. `git diff 6f6af98..origin/main` shows no changes under
   `backend/prisma`; no migration folder was added.
2. auth/RBAC/agent-actor/MCP: YES, this is the whole PR. It rewrites the
   agent-actor pilot fence: `AGENT_ACTOR_READ_TOOLS` in
   `backend/src/auth/agent-actor.policy.ts` shrinks from 8 read tools
   (list_my_projects, get_project, search_projects, list_my_tasks, get_task,
   list_project_tasks, list_task_subtasks, list_task_comments) to a single new
   tool `get_project_open_tasks`; `agentActorToolAllowed` now requires both
   `read:tasks` and `read:projects` scopes and rejects any `write:*` scope
   instead of matching the tool's scope map entry. All denial messages collapse
   to the generic "Agent actor denied" (and generic `agent_actor_denied` 403
   bodies in `backend/src/mcp/mcp.service.ts`), workspace-mismatch inside a
   tool call now returns the generic denial for agent actors, and the audit
   log details gain `person`, the granted `scopes` (capped at 32) and log the
   configured `workspaceId` instead of the token's claimed workspace.
   `backend/src/mcp/mcp.tools.ts` adds an `openOnly` mode to `listProjectTasks`
   that pins the project and tasks to the actor's workspace and excludes
   COMPLETED/CANCELLED tasks, throwing "Agent actor denied" on miss.
3. Behind a flag: NO new flag. The pilot stays gated by the pre-existing
   `PROJECT_OPS_AGENT_ACTOR_ENABLED` (must be the string `true`, default
   `false` in `backend/.env.example` line 210) plus
   `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID` and `PROJECT_OPS_AGENT_ACTOR_AGENTS`
   (both must be non-empty or `authorize` denies everything). The new MCP tool
   `get_project_open_tasks` itself is NOT behind a flag: it registers
   unconditionally in the MCP surface (spec count goes 68 to 69 in
   `backend/src/mcp/mcp-service-gating.spec.ts`) and needs
   `read:projects` + `read:tasks`.
4. Frontend only: NO. The only frontend file is the served discovery asset
   `frontend/public/.well-known/mcps.json`, which lists the new read-only
   tool with `scopes_required: ["read:projects", "read:tasks"]`.
5. Docs/tests only: NO. `agent-actor.spec.ts` and `mcp-service-gating.spec.ts`
   change, but they track real behavior changes above.

## What a release from main would carry

- Migrations: none. No Prisma change since `6f6af98`.
- Env vars: no new ones. The three agent-actor pilot vars above pre-date the
  baseline and are unchanged in the range; a deploy that has them set enables
  the pilot, one that does not has the pilot fully denied.

## Risk paragraph

#112 is contained: it touches the agent-actor pilot fence plus one new MCP
read tool, no migrations, no new env vars, and nothing in the human UI paths.
The risk is behavioral, not structural. If prod has the pilot enabled
(`PROJECT_OPS_AGENT_ACTOR_ENABLED=true` with workspace and agent lists set),
Brigade callers that relied on the previous 8 allowed read tools will start
getting generic 403s on all of them except the new `get_project_open_tasks`,
and denial messages no longer say why, so triage has to use the audit log,
which now records scopes. If prod has the pilot disabled (the `.env.example`
default is `false`), the only user-visible delta is the new
`get_project_open_tasks` tool in the MCP surface and `mcps.json`, which is
scope-gated, read-only, workspace-pinned and adds one endpoint to an already
large 69-tool surface. Either way this deploys as a low-risk, migration-free
api+ui image pair; the one thing a release runbook should confirm is whether
the pilot env vars are actually set on gpu-server before cutting the images.
