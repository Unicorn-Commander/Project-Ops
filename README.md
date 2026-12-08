<div align="center">

<img src="frontend/public/projectops-mascot.png" width="120" alt="Project-Ops unicorn mascot">

# Project-Ops

**Projects, tasks, time and invoices, for a small company and the AI agents working beside it.**

[Website](https://unicorncommander.ai) · [Docs](docs/README.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

</div>

<p align="center">
  <img src="docs/screenshots/dashboard.webp" width="1080" alt="Project-Ops dashboard with project status, priorities and upcoming work">
</p>

## What it is

Project-Ops is an open-source workspace where a small company runs its projects, client work and the time that becomes an invoice, together with the AI agents it employs. People review and approve; agents read projects, update tasks, attach documents and log time through scoped MCP tools.

## What it does today

- **Portfolio at a glance.** A dashboard, Kanban board, My Tasks view and a master schedule connect daily tasks to project status and deadlines.
- **Projects with real structure.** Subtasks, dependencies, recurring schedules (a supported daily, weekly and monthly RRULE subset), custom fields, comments and documents stored in S3-compatible object storage.
- **Time that becomes money.** Timers, manual entries, timesheet submission and approval, and draft invoices with a PDF preview. Live invoice sync to Accounting-Ops exists but is off by default behind an explicit feature flag.
- **Triage before commitment.** Agents and trusted integrations propose action items; the queue keeps proposals separate from tasks until a human approves them.
- **A client portal.** Client users get scoped access to their projects, explicitly shared documents, approvals and read-only invoices.
- **Automation.** When/if/then rules assign tasks, change status and notify users; outbound webhooks are HMAC-SHA256 signed with retries and a delivery log.
- **Organizations and contacts.** Contacts and parent/child organizations with rollups, linked to their projects.
- **Built for agents.** A stateless Streamable HTTP MCP server at `/api/v1/mcp` with workspace-bound, scope-limited personal access tokens; every tool call is checked against the calling user's role and permissions.
- **Self-hostable today.** Docker Compose brings up the app with local email/password sign-in; your own Keycloak adds optional OIDC sign-in.

## Part of Unicorn Commander

Project-Ops is one app of Unicorn Commander, a suite of open-source business apps that share one sign-in through Keycloak (optional OIDC) and expose their work to AI agents over MCP. The other apps cover accounting, contacts, customers, email and meetings; Project-Ops talks to them through explicit, individually configured integrations, and every one of them works standalone.

### Agents and MCP

Authenticate with `Authorization: Bearer <personal-access-token>`. A personal access token (prefix `po_pat_`) is bound to one workspace and grants selected scopes; tool execution also checks the user's role, so discovery of a tool does not mean the token may invoke it. Ask a running server for `tools/list` to see its available tools; time and billing tools disappear when `TIME_TRACKING_ENABLED` is off. For clients accepting an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "project-ops": {
      "type": "http",
      "url": "http://127.0.0.1:3201/api/v1/mcp",
      "headers": { "Authorization": "Bearer <personal-access-token>" }
    }
  }
}
```

The [MCP guide](docs/MCP_FOR_CODING_AGENTS.md) covers token creation, scopes and revocation.

## Run it yourself

**Prerequisites:** Docker with Compose v2 and an interactive terminal. From the repository root:

```bash
cp .env.example .env
docker compose -f docker-compose.selfhost.yml up -d --build
```

Wait for the services to report healthy, then create the first account in a private terminal:

```bash
docker compose -f docker-compose.selfhost.yml exec backend node dist/selfhost/bootstrap.js
```

The bootstrap creates a local admin, a workspace and an owner membership, and prints a generated login email and password once. Sign in at [http://127.0.0.1:3200/auth/login](http://127.0.0.1:3200/auth/login) and change the password. The UI is published on `127.0.0.1:3200` and the API on `127.0.0.1:3201`; the database is not published to the host.

Configuration is names only here; the [`.env.example`](.env.example) template explains each one:

| Variable | Purpose |
|---|---|
| `PROJECT_OPS_AUTH_MODE` | `local` (default) or `oidc`. |
| `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_CLIENT_ID`, `KEYCLOAK_CLIENT_SECRET` | Your own Keycloak, for optional OIDC sign-in. |
| `PROJECT_OPS_ACCESS_LIST` | First-login email/domain rules and assigned roles for OIDC users. |
| `MINIO_*` | S3-compatible storage for attachments and invoice PDF previews. |

Attachments need a reachable S3-compatible service; core projects, tasks and time tracking work without it. Secrets (database passwords, `JWT_SECRET`, an encryption key) are generated once into a named Docker volume: back that volume up together with the database. To work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md) and the [docs index](docs/README.md).

## Multi-user and multi-tenant

Work is scoped to a workspace. People join through invitations and hold one of the roles `GUEST`, `VIEWER`, `MEMBER`, `MANAGER`, `ADMIN` or `OWNER`, with a separate per-project role (`PROJECT_VIEWER`, `PROJECT_CONTRIBUTOR`, `PROJECT_MANAGER`); the last owner of a workspace is protected from removal. Data rows carry a `workspace_id`, and the migrations include row-level security policies keyed to a per-request workspace setting, with a `NOBYPASSRLS` runtime role intended for the application.

Being plain about the current state: the self-host Compose profile is a single-workspace install. It runs schema init with `prisma db push`, which does not install the multi-workspace RLS policies, and keeps `PROJECT_OPS_TENANCY_ENABLED=false`. Turning that flag on enables the application-level membership gate only, not database tenant isolation; a multi-tenant deployment must apply the tenancy migrations and policies deliberately.

## Hosted version

Hosted by Magic Unicorn at [https://unicorncommander.ai](https://unicorncommander.ai) (a Free account is open now).

## Contributing and security

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md), keep pull requests focused and run the backend lint, build and unit tests plus the frontend lint and build that CI exercises. Report suspected vulnerabilities privately through [SECURITY.md](SECURITY.md) or by email to support@unicorncommander.ai. Keep credentials, client records and production data out of issues.

## Licence

Project-Ops is licensed under the [Apache License 2.0](LICENSE); both package manifests declare `Apache-2.0`. See [NOTICE](NOTICE) for the copyright notice and [TRADEMARKS.md](TRADEMARKS.md) for the trademark policy.

© 2026 Magic Unicorn Unconventional Technology & Stuff Inc.
