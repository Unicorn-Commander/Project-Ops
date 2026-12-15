# PO-ERASE-1 operator person erasure

Map verified at main `8dba0b07` before implementation (schema line numbers below
refer to that commit). The user row becomes the tombstone; its id stays stable.

| Map group | Verified source |
| --- | --- |
| Delete route and cross-workspace guard | `backend/src/users/users.controller.ts:227`, `users.service.ts:500-557` |
| Identity fields, session generation, PAT cascade | `backend/prisma/schema.prisma:270-340`, `:362-385` |
| Memberships and project members | `schema.prisma:213-250` |
| Organization/contact creator and linked-user references | `schema.prisma:441-540` |
| Project, document, comment provenance | `schema.prisma:583-622`, `:659-694` |
| Audit SET NULL and task/comment references | `schema.prisma:704-735`, `:777-835` |
| Dependency, notification, saved-view references | `schema.prisma:856-911` |
| Custom fields, automation, webhook, approval soft references | `schema.prisma:967-1067` |
| Agent usage and triage references | `schema.prisma:1096-1179` |
| Time, rates, timesheet references | `schema.prisma:1196-1322` |
| Invitations, internal approvals, hashed login windows | `schema.prisma:1325-1399` |
| SQL FK actions | `backend/prisma/migrations/20260603051018_suite_tenancy_foundation/migration.sql:759-843`, `20260617190000_push_b_collab/migration.sql`, 20261109160000_internal_approvals/migration.sql |

Map corrections: `billing_rates.userId` (`schema.prisma:1261`) is also a soft
reference, retained for financial history. There is no session table, avatar,
or phone on User. Incrementing tokenVersion and disabling the account revoke
local sessions. Audit user references are SET NULL, not cascaded deletion.
Linked Contact and OrganizationContact profiles are scrubbed before unlinking;
unlinked profiles matching the normalized email are scrubbed too. Profiles merely
created by this user are preserved. Both contact types use tombstone emails containing the
contact id so multiple profiles cannot collide. Matching project clientEmail is
nulled. Hashed login windows stay.

## Running the command

Inside the backend container, use its compiled operator entrypoint:

```sh
node dist/operator/cli.js erase-person --user <local-user-id> --workspace <workspace-id>
node dist/operator/cli.js erase-person --user <local-user-id> --workspace <workspace-id> --apply --hold-check <reference|none-found>
```

Before applying, the operator must check Legal-Ops holds for this person. Do not
apply while a hold prevents erasure. `--apply` requires `--hold-check` with the
Legal-Ops hold/matter reference, or literal `none-found` after checking. The
reference is recorded in the ledger; supply an opaque reference, never PII.
Project-Ops has no hold store. A suite hold service would replace this interim
operator attestation flag.

`--workspace` defaults to explicitly configured `DEFAULT_WORKSPACE_ID`. There is
no implicit fallback. The workspace must have current or historical membership
for this person (including REVOKED membership under either identity key). Use a
database operator connection with BYPASSRLS; the runtime app role is refused, including in dry-run mode.
`--all-workspaces` explicitly permits erasing a shared identity with ACTIVE or
SUSPENDED memberships elsewhere. REVOKED memberships do not block the operation.
Both identity keys are fenced across affected membership, project-membership,
and invitation workspaces, including missing tombstones. The original SSO key
remains only where needed for membership revocation. Usage actor keys become
the same `erased-user` sentinel as other soft keys. After updates, every write
rule is read back; any remaining original match rolls back the transaction.
The user tombstone is checked for scrubbed fields, while explicit KEEP rules
and membership revocation keys intentionally retain their references.

Dry-run uses a read-only snapshot and reports per-table, per-column counts.
Counts describe the pre-change snapshot, so overlapping actions are not additive.
Apply recomputes the plan inside one serializable transaction. The command
`LOCK TABLE memberships, users IN SHARE ROW EXCLUSIVE MODE` blocks sign-ins and
membership writes for the length of apply. Run in a quiet window; lock timeout
(5 seconds), conflicts, permission errors, or tombstone email collisions abort everything. Retry from dry-run after
resolving the cause. IDs on stdout are shortened to eight characters. Raw database
errors are suppressed because they can contain PII. `erased+<full-id>@invalid`
is the tombstone email; username uses the full local id to retain uniqueness.

One `audit_logs` row with resource `person-erasure-v1`, action DELETE, and the
SHA-256 hex digest of the local id as resourceId records the version, hold-check
reference, scope flag, and counts. The ledger contains no raw or shortened user id.
It has no user FK, IP, user agent, or original PII. Its insertion is transactional.
That ledger makes a second apply a no-op, including session generation and
revocation timestamps. No schema migration is needed.

Financial rows and approval decisions remain; nullable approver references are
cleared as mapped, and client approval requester soft references become the
sentinel `erased-user`. Comment text, document contents, historical audit payloads,
usage records, and other retained free text are not rewritten. Audit details
containing the email or full name are counted and listed as KEPT with the
append-only audit reason. This command implements the mapped structured identity erasure, not content redaction
or upstream identity-provider deletion. The Keycloak account and other suite
apps require separate erasure steps in the interim chain; this command does not
touch them. Unlinked contact profiles are matched by case-insensitive, trimmed
email, not by name. Retained free text needs separate review if content redaction is required.

## Verification

Build first, then run the dedicated integration suite against a newly created,
fully migrated `po_erase_*` scratch database. Local runs require a Unix socket URL
in `PO_ERASE_TEST_DATABASE_URL` and never connect to application services:

```sh
npm run build
npm run test:integration -- --runInBand --runTestsByPath tests/integration/operator/erase-person.integration.test.ts
```

The suite leaves its fictional fixtures in that disposable database for inspection;
stop and discard only the scratch server/database you created. It compares full
row snapshots for dry-run, precise column edits, financial/audit retention,
workspace refusal, repeat apply, and ledger-failure rollback. It also exercises
the compiled CLI and refuses a tenant-limited runtime database role.
Locally the suite skips when its dedicated database URL is absent. With
`CI=true`, absence is an error. A configured but unreachable database fails the
suite. The `backend-erasure` CI job provisions its own `po_erase_ci` PostgreSQL
service, waits for its `pg_isready` health check, and connects over TCP at
`postgres:5432` on the isolated service network, matching the RLS integration
job. Only CI may use that specific TCP host, port, and database. The job applies
all migrations, builds the CLI, and runs this suite explicitly.
