# Brigade agent-actor MCP pilot (default off)

Project-Ops accepts one Brigade person-to-agent exchange bearer for one
`POST /api/v1/mcp` JSON-RPC `tools/call` only when
`PROJECT_OPS_AGENT_ACTOR_ENABLED=true`. No rollout is enabled by this change.
The pilot also requires:

- `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID`: exactly one existing workspace UUID.
- `PROJECT_OPS_AGENT_ACTOR_AGENTS`: explicit comma-separated `agent:<id>` values
  for the named agents approved by the operator (no wildcard).
- The existing `BRIGADE_TRUSTED_ISSUERS` trust configuration. Verification uses
  the existing issuer-specific `/.well-known/jwks.json` and RS256 path; no new
  key source or federation machine-principal elevation is introduced.

Brigade must supply its operator-managed agent/app scope ceiling before this
path is enabled. Project-Ops independently enforces the following allowlist:

| Tools | Required token scope |
| --- | --- |
| `list_my_projects`, `get_project`, `search_projects` | `read:projects` |
| `list_my_tasks`, `get_task`, `list_project_tasks`, `list_task_subtasks`, `list_task_comments` | `read:tasks` |

These are Project-Ops' existing manifest/PAT scope names. The illustrative
`projects:read` in the exchange design does **not** authorize a Project-Ops tool;
Brigade must mint the scope names from the active Project-Ops registration.
Every other tool, including other reads and every write, returns HTTP 403 even
if its scopes are present. Registering a new tool cannot expand this allowlist.

## Identity and request boundary

After signature verification, the verifier requires scalar `aud=project-ops`,
`act.sub=agent:<id>`, `act.client_id=brigade`, nonempty `jti`, numeric integer
`iat`/`exp`, positive lifetime at most 300 seconds, no future `iat`, and an
unexpired token. The shared JWT verifier also enforces `nbf` when supplied.
`scopes` must be an array of strings and include the tool's required read scope.

`sub` is the person's raw primary Keycloak issuer subject, looked up through
`User.keycloakId`, as in the existing primary Keycloak path. There is no local
user-id/email fallback, JIT creation, role synchronization, or membership seed.
The person must be active, have an ACTIVE membership in the pilot workspace,
and not be a portal CLIENT. This membership requirement applies even when
`PROJECT_OPS_TENANCY_ENABLED` is off. Additional OIDC issuers have namespaced
identities in Project-Ops; this contract lacks a source-issuer claim and therefore
does not support those identities. Existing person RBAC and tool visibility
checks still govern returned data.

The token's `workspace_id` must equal the pilot workspace and the request target
(path workspace parameter, then `X-Workspace-Id`, then the token claim).
`tenant_id` and `org_id` are not substitutes. `X-Uc-Uid` delegation is refused.
Agent bearers cannot access REST routes, initialize/list tools, use GET/DELETE,
or carry a JSON-RPC batch. Use normal MCP credentials for discovery/setup and
mint a fresh agent bearer for each direct `tools/call`; never expose it to the
model. It is not forwarded to cross-app tools or stored in the audit.

With the feature off, agent-shaped credentials remain refused and the existing
local, Keycloak, PAT and legacy federation paths retain their behavior. While
on, **all Brigade-issued MCP requests** must satisfy the new contract, so do
not enable this on an endpoint still serving legacy Brigade MCP credentials
without coordinating that migration. Other existing federation routes remain
unchanged for non-agent credentials.

## Replay and audit

The singleton verifier atomically consumes `(issuer, jti)` before awaiting
person/membership/tool checks. Concurrent requests cannot both dispatch, and a
denied tool attempt consumes the bearer too. Entries remain until `exp`; a
100,000-entry full store refuses further calls instead of evicting live entries.
The MCP dispatcher separately binds the verified person to the one admitted
tool/workspace and permits at most one invocation.

Replay storage is process-local (there is no Redis client in this backend).
The pilot must use **one backend process**. Multiple workers/replicas and
restarts lose cross-process replay protection; before restarting, stop minting,
disable the flag, wait five minutes for outstanding bearers to expire, then
restart. Shared atomic replay storage is required before any multi-process
rollout.

Each verified attempt after pilot configuration writes an `audit_logs` READ
row with resource `mcp_agent_actor`, subject (raw person sub), actor
(`agent:<id>`), client, claimed workspace, tool, decision (`allow`/`deny`),
reason and jti. The row is stored in the configured pilot workspace, including
attempts claiming another workspace; `userId` is populated once resolved.
No bearer, headers or tool arguments are logged. `allow` is the admission
authorization decision, not a claim that the tool returned data successfully;
ordinary tool RBAC/validation can still refuse execution. Missing audit storage
fails closed before dispatch. Unverifiable/expired/not-yet-valid signatures are
rejected by Passport before trusted claims can enter this audit path; disabled
or unconfigured pilots also reject before auditing.

## Offline verification

`src/auth/agent-actor.spec.ts` generates RSA keys and signs JWTs at runtime,
uses the existing offline JWKS adapter, and mocks database/audit collaborators.
It covers the contract, scope and tool fences, primary-sub lookup, active
membership, flag-off behavior, concurrent replay, signature/algorithm attacks,
audit failure and the MCP dispatch boundary. No committed keys/JWTs or network
calls are needed.
