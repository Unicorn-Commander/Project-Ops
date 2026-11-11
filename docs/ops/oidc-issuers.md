# OIDC issuer allowlist and agent-actor bearer (operator doc)

Two related auth capabilities: the multi-issuer OIDC allowlist for
Keycloak-realm bearer tokens, and the Brigade agent-actor read-only bearer
for MCP tool calls. All placeholders below are fictional (example.com).

## Environment variables and defaults

| Variable | Default | Purpose |
| --- | --- | --- |
| `OIDC_TRUSTED_ISSUERS` | unset | Comma-separated exact issuer URLs. Unset means the single realm issuer derived from `KEYCLOAK_URL` + `KEYCLOAK_REALM`, i.e. unchanged behavior. <!-- backend/src/auth/strategies/jwt.strategy.ts:69-80, backend/src/auth/strategies/jwt.strategy.ts:344-349 --> |
| `OIDC_ISSUER_AUDIENCES` | unset | Optional JSON object mapping an exact trusted issuer to its accepted `azp`/`aud` list. Unlisted issuers keep the default Keycloak audience list. Malformed JSON or an entry for an untrusted issuer fails startup. <!-- backend/src/auth/strategies/jwt.strategy.ts:381-410 --> |
| `KEYCLOAK_ENFORCE_AUDIENCE` | `true` | Audience gate for realm tokens. <!-- backend/src/auth/strategies/jwt.strategy.ts:96-99 --> |
| `KEYCLOAK_EXPECTED_AUDIENCES` | PO client id (`KEYCLOAK_CLIENT_ID`, default `project-ops`) | CSV of additional accepted `azp`/`aud` values for issuers without an override. <!-- backend/src/auth/strategies/jwt.strategy.ts:366-379 --> |
| `KEYCLOAK_MAX_TOKEN_LIFETIME_SECONDS` | `86400` | Max `exp - iat` for realm tokens; `0` disables. <!-- backend/src/auth/strategies/jwt.strategy.ts:412-428 --> |
| `BRIGADE_TRUSTED_ISSUERS` | the customer-facing Brigade prod broker issuer (see code; set empty to disable) | CSV of Brigade broker issuers whose `/.well-known/jwks.json` is trusted. <!-- backend/src/auth/strategies/jwt.strategy.ts:458-479 --> |
| `PROJECT_OPS_AGENT_ACTOR_ENABLED` | `false` | Agent-actor verifier switch; only the literal string `true` enables. <!-- backend/src/config/env.validation.ts:65-69, backend/src/auth/agent-actor.service.ts:25-27 --> |
| `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID` | empty | One allowed workspace UUID; required when enabled. <!-- backend/src/config/env.validation.ts:71-73 --> |
| `PROJECT_OPS_AGENT_ACTOR_AGENTS` | empty | CSV of exact `agent:<id>` actors; required when enabled. <!-- backend/src/config/env.validation.ts:75-78 --> |

Env examples live in `backend/.env.example`. <!-- backend/.env.example:46-49, backend/.env.example:208-213 -->

## Adding a second realm

1. Set `OIDC_TRUSTED_ISSUERS` to the primary realm issuer plus the new one,
   comma-separated, exact URLs without trailing differences, for example
   `https://auth.example.com/realms/uchub,https://auth2.example.com/realms/uchub`.
   <!-- backend/src/auth/strategies/jwt.strategy.ts:69-80 -->
2. If the new realm mints tokens for a different client id, add
   `OIDC_ISSUER_AUDIENCES={"https://auth2.example.com/realms/uchub":["project-ops-dev"]}`.
   Omit it to reuse the default audience list.
   <!-- backend/src/auth/strategies/jwt.strategy.ts:381-410 -->
3. Restart the backend. Startup logs `OIDC JWT validation enabled for N
   issuer(s)` and the audience-binding status.
   <!-- backend/src/auth/strategies/jwt.strategy.ts:231-241 -->

Each listed issuer gets its own OIDC discovery document and JWKS client,
fetched lazily and cached (10 minutes, rate limited). Users from an
additional issuer are stored under a namespaced `keycloakId`
(`oidc:<b64url(iss)>:<b64url(sub)>`) so identities from different realms
never collide, while primary-realm users keep their existing keys.
<!-- backend/src/auth/strategies/jwt.strategy.ts:263-309, backend/src/auth/auth.service.ts:182-198 -->

## What is validated per issuer

- `iss`: must exactly equal one allowlisted issuer; lookalike URLs (extra
  path, prefix) are rejected before any network fetch.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:184-188 -->
- Algorithm: realm-issuer tokens must be RS256; an HS256 token claiming a
  realm `iss` is refused (algorithm-confusion fence).
  <!-- backend/src/auth/strategies/jwt.strategy.ts:152-155 -->
- JWKS: the issuer's discovery document must echo the same `issuer` and
  provide an `https` `jwks_uri` on the same origin; the signature is then
  verified against that issuer's JWKS with the algorithm pinned to RS256
  and the `iss` claim checked.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:263-309, backend/src/auth/strategies/jwt.strategy.ts:316-336 -->
- `aud`/`azp`: with `KEYCLOAK_ENFORCE_AUDIENCE=true` (default) a match in
  `azp` or any `aud` entry against the issuer's expected set (per-issuer
  override, else the default list) is required; otherwise 401.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:441-450, backend/src/auth/strategies/jwt.strategy.ts:544-561 -->
- Lifetime: `exp - iat` must not exceed `KEYCLOAK_MAX_TOKEN_LIFETIME_SECONDS`.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:562-573 -->

## Agent-actor read-only bearers

A Brigade-brokered token whose `act.sub` starts with `agent:` is a reserved
shape on every route, even while the flag is off; it never falls through to
human resolution. When enabled, all trusted Brigade MCP requests go through
the verifier. <!-- backend/src/auth/strategies/jwt.strategy.ts:509-520, backend/src/auth/agent-actor.policy.ts:39-42 -->

Limits enforced by the verifier:

- Signature only via the existing Brigade trust: RS256 against the
  `BRIGADE_TRUSTED_ISSUERS` JWKS; locally signed agent claims are refused.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:159-168 -->
- Fixed claims: `aud=project-ops`, `act.client_id=brigade`, `act.sub`
  shaped `agent:<id>`, total lifetime at most 300 seconds, nonempty `jti`
  with in-process replay rejection.
  <!-- backend/src/auth/agent-actor.service.ts:48-73, backend/src/auth/agent-actor.service.ts:95-103 -->
- Pilot boundary: the actor must be in `PROJECT_OPS_AGENT_ACTOR_AGENTS` and
  the workspace must equal `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID`.
  <!-- backend/src/auth/agent-actor.service.ts:74-81 -->
- Shape: exactly one `POST` JSON-RPC `tools/call` to the MCP endpoint; no
  batches, no `X-Uc-Uid`. <!-- backend/src/auth/agent-actor.service.ts:82-94 -->
- Read-only tools only: the eight enumerated tools (`list_my_projects`,
  `get_project`, `search_projects`, `list_my_tasks`, `get_task`,
  `list_project_tasks`, `list_task_subtasks`, `list_task_comments`), each
  requiring its `read:*` scope to appear in the token `scopes`. Adding a
  tool or a write scope elsewhere does not expand this set.
  <!-- backend/src/auth/agent-actor.policy.ts:6-15, backend/src/auth/agent-actor.policy.ts:29-37 -->
- The person (`sub`) must already be an active non-CLIENT workspace member;
  no JIT creation. Every decision writes a fail-closed audit row.
  <!-- backend/src/auth/agent-actor.service.ts:105-119, backend/src/auth/agent-actor.service.ts:136-156 -->

See `docs/agent-actor-verifier.md` for the full runbook.

## Verify (placeholders only, no real tokens)

Offline regression from `backend` (no network):
`npm test -- --ci --runInBand --runTestsByPath src/auth/strategies/jwt.strategy.issuers.spec.ts src/auth/agent-actor.spec.ts`.
<!-- backend/src/auth/strategies/jwt.strategy.issuers.spec.ts:42, backend/src/auth/agent-actor.spec.ts:60 -->

Live shape check with an operator-supplied token from the real issuer:

```sh
curl --silent --show-error --include --request POST \
  'https://project-ops.example.com/api/v1/mcp' \
  --header 'Authorization: Bearer <AGENT_EXCHANGE_TOKEN_PLACEHOLDER>' \
  --header 'X-Workspace-Id: <PILOT_WORKSPACE_UUID_PLACEHOLDER>' \
  --header 'Content-Type: application/json' \
  --header 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_my_projects","arguments":{}}}'
```

Expect 200 with the tool result and an audit row `decision=allow`,
`reason=authorized`; replaying the same bearer must deny with
`reason=replay`. <!-- backend/src/auth/agent-actor.service.ts:95-103, backend/src/auth/agent-actor.service.ts:136-156 -->

## Rollback

- Issuer allowlist: unset `OIDC_TRUSTED_ISSUERS` and
  `OIDC_ISSUER_AUDIENCES`, restart. Behavior returns to the single
  `KEYCLOAK_URL`/`KEYCLOAK_REALM` issuer; primary-realm identities are
  untouched because only additional issuers use the `oidc:` namespace.
  <!-- backend/src/auth/strategies/jwt.strategy.ts:69-80, backend/src/auth/auth.service.ts:182-198 -->
- Agent actors: set `PROJECT_OPS_AGENT_ACTOR_ENABLED=false` (or unset).
  Agent-shaped credentials are then refused outright, not downgraded to
  human resolution. Tokens live at most 300 seconds; wait five minutes
  before any restart that would clear the process-local replay store.
  <!-- backend/src/auth/agent-actor.service.ts:25-31, backend/src/auth/agent-actor.service.ts:60-65, backend/src/auth/strategies/jwt.strategy.ts:509-520 -->
