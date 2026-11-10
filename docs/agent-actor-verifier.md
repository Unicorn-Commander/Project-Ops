# Agent-actor verifier operator runbook

The verifier admits a Brigade agent acting as an existing person for one
`POST /api/v1/mcp` JSON-RPC `tools/call`. It verifies the Brigade RS256 signature,
then restricts the actor, workspace, person, scope and tool before dispatch.
The admitted identity is the person, with separate agent attribution.
Sources: [backend/src/auth/strategies/jwt.strategy.ts:157–179](../backend/src/auth/strategies/jwt.strategy.ts#L157-L179),
[backend/src/auth/agent-actor.service.ts:74–134](../backend/src/auth/agent-actor.service.ts#L74-L134),
[backend/src/auth/agent-actor.spec.ts:94–105](../backend/src/auth/agent-actor.spec.ts#L94-L105).

## Configuration and off-state behavior

There is one verifier enable flag: `PROJECT_OPS_AGENT_ACTOR_ENABLED`. Its default
is the string `false`; only the exact string `true` enables the verifier.
Startup validation accepts `true` or `false` and, when enabled, requires a
workspace UUID and a nonempty agent list. The runtime also rejects an empty
parsed list. Sources: [backend/src/config/env.validation.ts:65–78](../backend/src/config/env.validation.ts#L65-L78),
[backend/src/auth/agent-actor.service.ts:25–41](../backend/src/auth/agent-actor.service.ts#L25-L41).

Environment inventory (names only; obtain deployment values through the approved
operator configuration process):

| Name | Purpose and source |
| --- | --- |
| `PROJECT_OPS_AGENT_ACTOR_ENABLED` | Verifier switch; [backend/src/auth/agent-actor.service.ts:25–26](../backend/src/auth/agent-actor.service.ts#L25-L26). |
| `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID` | One allowed workspace; [backend/src/auth/agent-actor.service.ts:32](../backend/src/auth/agent-actor.service.ts#L32), [backend/src/auth/agent-actor.service.ts:74–80](../backend/src/auth/agent-actor.service.ts#L74-L80). |
| `PROJECT_OPS_AGENT_ACTOR_AGENTS` | Comma-separated exact actor allowlist; [backend/src/auth/agent-actor.service.ts:33–38](../backend/src/auth/agent-actor.service.ts#L33-L38), [backend/src/auth/agent-actor.service.ts:76](../backend/src/auth/agent-actor.service.ts#L76). |
| `BRIGADE_TRUSTED_ISSUERS` | Existing issuer-specific JWKS trust; [backend/src/auth/strategies/jwt.strategy.ts:458–479](../backend/src/auth/strategies/jwt.strategy.ts#L458-L479). |
| `BRIGADE_EXPECTED_AUDIENCE` | Existing legacy federation audience setting; the agent verifier independently requires its fixed audience; [backend/src/auth/strategies/jwt.strategy.ts:87–88](../backend/src/auth/strategies/jwt.strategy.ts#L87-L88), [backend/src/auth/agent-actor.service.ts:50](../backend/src/auth/agent-actor.service.ts#L50). |
| `PROJECT_OPS_TENANCY_ENABLED` | Separate tenancy switch; turning it off does not bypass agent membership checks; [backend/src/auth/agent-actor.spec.ts:264–275](../backend/src/auth/agent-actor.spec.ts#L264-L275). |

Any string `act.sub` starting with `agent:` is reserved on every route, even
while the flag is off. Such credentials are refused rather than falling through
to human/legacy federation resolution. Legacy non-agent federation credentials
retain their resolution while off. **While enabled, all trusted Brigade-issued
MCP requests enter this verifier**, including those with missing or malformed
`act`; coordinate existing Brigade MCP clients before enabling.
Sources: [backend/src/auth/agent-actor.policy.ts:39–42](../backend/src/auth/agent-actor.policy.ts#L39-L42),
[backend/src/auth/strategies/jwt.strategy.ts:507–520](../backend/src/auth/strategies/jwt.strategy.ts#L507-L520),
[backend/src/auth/agent-actor.service.ts:31](../backend/src/auth/agent-actor.service.ts#L31),
[backend/src/auth/agent-actor.spec.ts:236–253](../backend/src/auth/agent-actor.spec.ts#L236-L253).

## Token and tool contract

Require scalar `aud` equal to `project-ops`, a raw primary Keycloak person `sub`
(not an `oidc:` identity), `act.sub` shaped as `agent:<id>`, and `act.client_id`
equal to `brigade`. Require nonempty `jti`, integer `iat`/`exp`, no future `iat`,
an unexpired positive lifetime of at most 300 seconds, and `scopes` as an array
of strings. The shared signature verifier also rejects future `nbf`.
Sources: [backend/src/auth/agent-actor.service.ts:48–72](../backend/src/auth/agent-actor.service.ts#L48-L72),
[backend/src/auth/agent-actor.spec.ts:201–233](../backend/src/auth/agent-actor.spec.ts#L201-L233).

The person must already exist by `User.keycloakId`, be active, not have the
`CLIENT` role, and have ACTIVE membership in the configured workspace. No
email/local-ID fallback, JIT creation or grant seeding occurs. The token's
`workspace_id` must match the configured workspace; explicit request addressing
uses path workspace parameter before `X-Workspace-Id`, otherwise the token claim.
`tenant_id` alone is insufficient. Sources:
[backend/src/auth/agent-actor.service.ts:74–80](../backend/src/auth/agent-actor.service.ts#L74-L80),
[backend/src/auth/agent-actor.service.ts:105–114](../backend/src/auth/agent-actor.service.ts#L105-L114),
[backend/src/common/workspace/membership.service.ts:155–164](../backend/src/common/workspace/membership.service.ts#L155-L164),
[backend/src/common/workspace/workspace.util.ts:91–99](../backend/src/common/workspace/workspace.util.ts#L91-L99),
[backend/src/auth/agent-actor.spec.ts:208–210](../backend/src/auth/agent-actor.spec.ts#L208-L210).

Only these eight tools are allowed. Each also requires its listed scope; adding
another read tool or supplying write scopes does not expand the allowlist.
Sources: [backend/src/auth/agent-actor.policy.ts:6–15](../backend/src/auth/agent-actor.policy.ts#L6-L15),
[backend/src/auth/agent-actor.policy.ts:29–36](../backend/src/auth/agent-actor.policy.ts#L29-L36).

| Tool | Required scope | Scope source |
| --- | --- | --- |
| `list_my_projects` | `read:projects` | [backend/src/auth/pat/pat.constants.ts:57](../backend/src/auth/pat/pat.constants.ts#L57) |
| `get_project` | `read:projects` | [backend/src/auth/pat/pat.constants.ts:58](../backend/src/auth/pat/pat.constants.ts#L58) |
| `search_projects` | `read:projects` | [backend/src/auth/pat/pat.constants.ts:59](../backend/src/auth/pat/pat.constants.ts#L59) |
| `list_my_tasks` | `read:tasks` | [backend/src/auth/pat/pat.constants.ts:67](../backend/src/auth/pat/pat.constants.ts#L67) |
| `get_task` | `read:tasks` | [backend/src/auth/pat/pat.constants.ts:68](../backend/src/auth/pat/pat.constants.ts#L68) |
| `list_project_tasks` | `read:tasks` | [backend/src/auth/pat/pat.constants.ts:69](../backend/src/auth/pat/pat.constants.ts#L69) |
| `list_task_subtasks` | `read:tasks` | [backend/src/auth/pat/pat.constants.ts:70](../backend/src/auth/pat/pat.constants.ts#L70) |
| `list_task_comments` | `read:tasks` | [backend/src/auth/pat/pat.constants.ts:71](../backend/src/auth/pat/pat.constants.ts#L71) |

Agent bearers cannot initialize, list tools, call REST routes, send batches,
use GET/DELETE or supply `X-Uc-Uid`. Use ordinary MCP credentials for discovery
and a fresh exchanged bearer for each direct tool call. The dispatcher binds
the admitted tool and workspace and permits at most one invocation; the
controller does not forward the agent bearer to cross-app tools.
Sources: [backend/src/auth/agent-actor.service.ts:82–93](../backend/src/auth/agent-actor.service.ts#L82-L93),
[docs/agent-actor-mcp-pilot.md:47–53](agent-actor-mcp-pilot.md#L47-L53),
[backend/src/mcp/mcp.service.ts:232–251](../backend/src/mcp/mcp.service.ts#L232-L251),
[backend/src/mcp/mcp.controller.ts:94–98](../backend/src/mcp/mcp.controller.ts#L94-L98).

## Replay protection and fail-closed audit

The process-local map atomically consumes `(iss, jti)` before awaiting person,
membership or tool checks. Entries expire at `exp`; live entries are never
evicted. Reuse or capacity of 100,000 entries causes denial. A tool-scope denial
or audit failure after consumption also spends the bearer. **Use one backend
process only**: workers/replicas do not share replay state, and restarting loses
it. Sources: [backend/src/auth/agent-actor.service.ts:14–16](../backend/src/auth/agent-actor.service.ts#L14-L16),
[backend/src/auth/agent-actor.service.ts:95–117](../backend/src/auth/agent-actor.service.ts#L95-L117),
[backend/src/auth/agent-actor.spec.ts:333–357](../backend/src/auth/agent-actor.spec.ts#L333-L357),
[docs/agent-actor-mcp-pilot.md:71–76](agent-actor-mcp-pilot.md#L71-L76).

After signature verification and the enabled/configured checks, attempts write
an audit `READ` with resource `mcp_agent_actor` into the **configured** workspace,
even if the token claims another workspace. Details contain subject, actor,
client, claimed workspace, tool, decision, reason and jti; `userId` is supplied
once resolved. Strings are capped at 256 characters. The dedicated audit stores
no JWT, headers or tool arguments. Missing audit storage returns no row and
blocks dispatch. The service raises `ServiceUnavailableException`, but the JWT
strategy converts it to `UnauthorizedException('Invalid token')` (HTTP 401);
check audit availability when diagnosing this response. `allow`/`authorized`
records admission, not successful tool execution. Sources:
[backend/src/auth/agent-actor.service.ts:120–161](../backend/src/auth/agent-actor.service.ts#L120-L161),
[backend/src/audit/audit.service.ts:49–82](../backend/src/audit/audit.service.ts#L49-L82),
[backend/src/auth/strategies/jwt.strategy.ts:615–620](../backend/src/auth/strategies/jwt.strategy.ts#L615-L620),
[docs/agent-actor-mcp-pilot.md:78–88](agent-actor-mcp-pilot.md#L78-L88).

Disabled/unconfigured pilots reject before this audit block; invalid signatures,
expired tokens and future `nbf` can fail earlier in JWT verification. Do not
expect a dedicated admission row for every authentication failure.
Sources: [backend/src/auth/agent-actor.service.ts:29–47](../backend/src/auth/agent-actor.service.ts#L29-L47),
[backend/src/auth/agent-actor.spec.ts:236–241](../backend/src/auth/agent-actor.spec.ts#L236-L241),
[backend/src/auth/agent-actor.spec.ts:359–370](../backend/src/auth/agent-actor.spec.ts#L359-L370),
[docs/agent-actor-mcp-pilot.md:86–88](agent-actor-mcp-pilot.md#L86-L88).

## Enable for ONE dogfood org

1. Select the org's one existing Project-Ops workspace UUID and approved named
   agents. This is a workspace allowlist, not a per-org flag or an `org_id`
   alias. Confirm the existing person's active membership before proceeding.
   Sources: [backend/src/auth/agent-actor.service.ts:32–41](../backend/src/auth/agent-actor.service.ts#L32-L41),
   [backend/src/auth/agent-actor.service.ts:74–80](../backend/src/auth/agent-actor.service.ts#L74-L80),
   [backend/src/auth/agent-actor.service.ts:105–114](../backend/src/auth/agent-actor.service.ts#L105-L114).
2. Keep the flag off while preparing the single-process dogfood backend. Confirm
   the intended Brigade issuer trust and its `/.well-known/jwks.json`, and have
   Brigade's operator-managed agent/app scope ceiling in place. Coordinate
   migration of legacy Brigade MCP clients before enabling on their endpoint.
   Sources: [backend/src/auth/strategies/jwt.strategy.ts:458–479](../backend/src/auth/strategies/jwt.strategy.ts#L458-L479),
   [docs/agent-actor-mcp-pilot.md:15–16](agent-actor-mcp-pilot.md#L15-L16),
   [docs/agent-actor-mcp-pilot.md:55–76](agent-actor-mcp-pilot.md#L55-L76).
3. Configure `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID` with that single UUID and
   `PROJECT_OPS_AGENT_ACTOR_AGENTS` with the explicit comma-separated actor IDs
   (for example, `agent:sample-reader`; no wildcard). Set
   `PROJECT_OPS_AGENT_ACTOR_ENABLED` to the exact string `true` for that dogfood
   backend through the normal configuration/restart procedure. Leave other
   deployments off. If this backend previously accepted agent tokens, follow
   the drain procedure below before restart. Sources:
   [backend/src/config/env.validation.ts:65–78](../backend/src/config/env.validation.ts#L65-L78),
   [backend/src/auth/agent-actor.service.ts:25–41](../backend/src/auth/agent-actor.service.ts#L25-L41),
   [backend/src/auth/agent-actor.service.ts:76–80](../backend/src/auth/agent-actor.service.ts#L76-L80),
   [docs/agent-actor-mcp-pilot.md:71–76](agent-actor-mcp-pilot.md#L71-L76).

## Verify admission and isolation

Use an operator-controlled client with a fresh Brigade exchange token satisfying
the contract above and `read:projects`. The following is a request shape only:
the host, token and workspace are placeholders. Use a direct single tool call,
without an initialization request using the same bearer. Sources:
[backend/src/auth/agent-actor.spec.ts:36–54](../backend/src/auth/agent-actor.spec.ts#L36-L54),
[backend/src/auth/agent-actor.spec.ts:94–105](../backend/src/auth/agent-actor.spec.ts#L94-L105),
[backend/src/mcp/mcp.controller.ts:100–103](../backend/src/mcp/mcp.controller.ts#L100-L103),
[backend/src/auth/agent-actor.service.ts:82–103](../backend/src/auth/agent-actor.service.ts#L82-L103).

```sh
curl --silent --show-error --include --request POST \
  'https://project-ops.example.com/api/v1/mcp' \
  --header 'Authorization: Bearer <FRESH_AGENT_EXCHANGE_TOKEN>' \
  --header 'X-Workspace-Id: <PILOT_WORKSPACE_UUID>' \
  --header 'Content-Type: application/json' \
  --header 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_my_projects","arguments":{}}}'
```

Check both the tool result and the admission audit: expect the existing person's
identity and `decision=allow`, `reason=authorized`, with the selected actor,
workspace, tool and jti. An admission row alone does not prove successful tool
execution. Sources: [backend/src/auth/agent-actor.spec.ts:158–195](../backend/src/auth/agent-actor.spec.ts#L158-L195),
[docs/agent-actor-mcp-pilot.md:83–88](agent-actor-mcp-pilot.md#L83-L88).

Repeat the exact request with the same bearer before expiry: expect rejection
and a `deny`/`replay` audit. With separate fresh tokens, verify that another
workspace, an unlisted actor, a missing read scope, and an unlisted tool such as
`list_members` are rejected. Unlisted tools return 403 despite their scopes.
Sources: [backend/src/auth/agent-actor.spec.ts:201–233](../backend/src/auth/agent-actor.spec.ts#L201-L233),
[backend/src/auth/agent-actor.spec.ts:288–315](../backend/src/auth/agent-actor.spec.ts#L288-L315),
[backend/src/auth/agent-actor.spec.ts:333–347](../backend/src/auth/agent-actor.spec.ts#L333-L347).

For offline regression verification, run the existing focused suite from
`backend`: `npm test -- --ci --runInBand --runTestsByPath src/auth/agent-actor.spec.ts`.
It generates signing keys at runtime, substitutes offline JWKS and mocks
database/audit collaborators, including audit failure; do not break dogfood audit
storage to simulate that case. Sources:
[backend/package.json:17](../backend/package.json#L17),
[docs/agent-actor-mcp-pilot.md:90–97](agent-actor-mcp-pilot.md#L90-L97),
[backend/src/auth/agent-actor.spec.ts:350–357](../backend/src/auth/agent-actor.spec.ts#L350-L357).

## Roll back or restart

Stop minting agent bearers and disable the flag (exact string `false`). Because
replay state is process-local, wait at least five minutes after the last issuance
before restarting or re-enabling. If applying the flag requires a restart, keep
the replacement backend disabled throughout that expiry window; do not restart
an enabled verifier with outstanding tokens. Shared atomic replay storage is
required before expanding to multiple processes. Sources:
[backend/src/auth/agent-actor.service.ts:14–31](../backend/src/auth/agent-actor.service.ts#L14-L31),
[backend/src/auth/agent-actor.service.ts:60–65](../backend/src/auth/agent-actor.service.ts#L60-L65),
[docs/agent-actor-mcp-pilot.md:71–76](agent-actor-mcp-pilot.md#L71-L76).

Verify that an otherwise valid `act.sub=agent:<id>` credential is rejected while
off and does not fall through to legacy identity resolution. No dedicated
admission audit row is expected while off. Confirm the ordinary non-agent
federation path still resolves; switching the flag off does not make agent
credentials usable as human credentials. Sources:
[backend/src/auth/agent-actor.spec.ts:236–253](../backend/src/auth/agent-actor.spec.ts#L236-L253),
[backend/src/auth/strategies/jwt.strategy.ts:509–520](../backend/src/auth/strategies/jwt.strategy.ts#L509-L520).
