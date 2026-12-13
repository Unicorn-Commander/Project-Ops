# Project-Ops customer data export and deletion

Evidence revision: `c9c016c`, the repository commit inspected for this runbook.
Every table, column, key, and foreign-key rule below is from that revision. The
SQL is read-only unless it is prefixed with `WRITE: run only inside a
transaction after the export ran`. Replace placeholders only with the approved
customer values. The examples are fictional: workspace/org
`00000000-0000-4000-8000-000000000001` and person `ana@example.com`.

## EXPORT

### Engine, database, and identity keys

- The engine is PostgreSQL. The database name is `project_ops` in both the
  hosted compose configuration (`infrastructure/docker/docker-compose.yml:17-24,
  110 @ c9c016c`) and self-host compose (`docker-compose.selfhost.yml:16-23 @
  c9c016c`). Read `DATABASE_URL` by environment name only; never put its value
  in an export or ticket (`backend/prisma/schema.prisma:5-8 @ c9c016c`).
- The suite tenant is `workspaces.id`, not `organizations.id`. Ops-Center's org
  UUID is `workspaces.orgId`; resolve it to one workspace before exporting.
  `organizations.id` is a client/company record inside a workspace, explicitly
  not the tenancy boundary (`backend/prisma/schema.prisma:178-200,330-389 @
  c9c016c`).
- A person is `users.id` (local UUID), `users.email`, or `users.keycloakId`.
  `keycloakId` is the Keycloak/uchub `sub`. A membership key is
  `COALESCE(users.keycloakId, users.id)` and is paired with `memberships.workspaceId`;
  it is not a foreign key (`backend/prisma/schema.prisma:202-214,221-283 @
  c9c016c`; `backend/src/common/workspace/membership.service.ts:45-70 @
  c9c016c`). Resolve Ana once, check that the identifiers identify one user,
  then use the resulting `:user_id`, `:email`, `:keycloak_sub`, and
  `:workspace_id` placeholders.

Resolve a suite org without exposing unrelated rows:

```sql
SELECT "id", "orgId", "slug", "displayName", "status"
FROM "workspaces"
WHERE "id" = :workspace_id OR "orgId" = :org_id;
```

The following is the complete customer-scoped relational inventory. Use
`to_jsonb(t)` only after applying the redaction subtraction shown in the
query. Inspect nested JSON fields for token/key/password material before
release. These predicates are the export boundary; never export an entire
database or an entire workspace's rows for a person request.

### Organization/workspace export queries

Each query below is read-only. The evidence range names the schema model,
columns, and relation rules for that table.

```sql
-- workspaces: id, orgId, displayName, status and tenant settings.
SELECT to_jsonb(t) AS row FROM "workspaces" t
WHERE t."id" = :workspace_id;

-- memberships: userKey, workspaceId, role and membership status.
SELECT to_jsonb(t) AS row FROM "memberships" t
WHERE t."workspaceId" = :workspace_id;

-- users belonging to this workspace through the non-FK membership key.
SELECT to_jsonb(t) - 'password' AS row FROM "users" t
WHERE t."id" IN (
  SELECT u."id" FROM "users" u
  JOIN "memberships" m ON m."userKey" = COALESCE(u."keycloakId", u."id")
  WHERE m."workspaceId" = :workspace_id
);

-- personal access tokens bound to the workspace or owned by its members.
SELECT to_jsonb(t) - 'tokenHash' AS row FROM "personal_access_tokens" t
WHERE t."workspaceId" = :workspace_id
   OR t."userId" IN (
     SELECT u."id" FROM "users" u
     JOIN "memberships" m ON m."userKey" = COALESCE(u."keycloakId", u."id")
     WHERE m."workspaceId" = :workspace_id
   );

SELECT to_jsonb(t) AS row FROM "organizations" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "organization_contacts" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) - 'invitationToken' AS row FROM "contacts" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "projects" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "documents" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "comments" t
WHERE t."workspaceId" = :workspace_id;

-- Include legacy audit rows tied to this tenant's project even if workspaceId is NULL.
SELECT to_jsonb(t) AS row FROM "audit_logs" t
WHERE t."workspaceId" = :workspace_id
   OR t."projectId" IN (
     SELECT p."id" FROM "projects" p WHERE p."workspaceId" = :workspace_id
   );

SELECT to_jsonb(t) AS row FROM "tasks" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "task_comments" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "task_dependencies" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "notifications" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "saved_views" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "custom_field_definitions" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "automation_rules" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) - 'secret' AS row FROM "webhook_endpoints" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "webhook_deliveries" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "approvals" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "agent_events" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "triage_proposals" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "time_entries" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "billing_rates" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "timesheet_periods" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) - 'tokenHash' AS row FROM "workspace_invitations" t
WHERE t."workspaceId" = :workspace_id;

SELECT to_jsonb(t) AS row FROM "internal_approvals" t
WHERE t."workspaceId" = :workspace_id;
```

Evidence for the query blocks, in table order: `workspaces` and
`memberships` are `backend/prisma/schema.prisma:178-215 @ c9c016c`; `users` and
`personal_access_tokens` are `:221-323`; `organizations`,
`organization_contacts`, and `contacts` are `:330-487`; `projects`,
`documents`, `comments`, and `audit_logs` are `:489-669`; `tasks`,
`task_comments`, `task_dependencies`, `notifications`, and `saved_views` are
`:700-845`; `custom_field_definitions`, `automation_rules`,
`webhook_endpoints`, `webhook_deliveries`, and `approvals` are `:902-1000`;
`agent_events` and `triage_proposals` are `:1031-1114`; `time_entries`,
`billing_rates`, and `timesheet_periods` are `:1130-1256`; and
`workspace_invitations` and `internal_approvals` are `:1259-1313`, all at
`c9c016c`.

### Person export queries

The person export includes the `users` and `memberships` rows above, then only
rows directly keyed to this person. It does not include every row in the
workspace merely because Ana is a member. Use `:user_id` after identity
resolution and `:keycloak_sub` only when non-null.

```sql
SELECT to_jsonb(t) - 'password' AS row FROM "users" t
WHERE t."id" = :user_id;

SELECT to_jsonb(t) AS row FROM "memberships" t
WHERE t."workspaceId" = :workspace_id
  AND t."userKey" IN (:user_id, :keycloak_sub);

SELECT to_jsonb(t) - 'tokenHash' AS row FROM "personal_access_tokens" t
WHERE t."userId" = :user_id;

SELECT to_jsonb(t) - 'invitationToken' AS row FROM "contacts" t
WHERE t."userId" = :user_id;

SELECT to_jsonb(t) AS row FROM "organization_contacts" t
WHERE t."userId" = :user_id;

SELECT to_jsonb(t) AS row FROM "projects" t
WHERE t."workspaceId" = :workspace_id
  AND (t."createdById" = :user_id OR t."assignedToId" = :user_id);

SELECT to_jsonb(t) AS row FROM "documents" t
WHERE t."workspaceId" = :workspace_id AND t."uploadedById" = :user_id;

SELECT to_jsonb(t) AS row FROM "comments" t
WHERE t."workspaceId" = :workspace_id AND t."authorId" = :user_id;

SELECT to_jsonb(t) AS row FROM "audit_logs" t
WHERE t."workspaceId" = :workspace_id AND t."userId" = :user_id;

SELECT to_jsonb(t) AS row FROM "tasks" t
WHERE t."workspaceId" = :workspace_id
  AND (t."createdById" = :user_id OR t."assignedToId" = :user_id);

SELECT to_jsonb(t) AS row FROM "task_comments" t
WHERE t."workspaceId" = :workspace_id AND t."authorId" = :user_id;

SELECT to_jsonb(t) AS row FROM "notifications" t
WHERE t."workspaceId" = :workspace_id AND t."userId" = :user_id;

SELECT to_jsonb(t) AS row FROM "saved_views" t
WHERE t."workspaceId" = :workspace_id AND t."userId" = :user_id;

SELECT to_jsonb(t) AS row FROM "agent_events" t
WHERE t."workspaceId" = :workspace_id
  AND t."actorKey" IN (:user_id, :keycloak_sub);

SELECT to_jsonb(t) AS row FROM "triage_proposals" t
WHERE t."workspaceId" = :workspace_id AND t."createdById" = :user_id;

SELECT to_jsonb(t) AS row FROM "time_entries" t
WHERE t."workspaceId" = :workspace_id
  AND (t."userId" = :user_id OR t."approvedById" = :user_id);

SELECT to_jsonb(t) AS row FROM "billing_rates" t
WHERE t."workspaceId" = :workspace_id
  AND (t."userId" = :user_id OR t."createdById" = :user_id);

SELECT to_jsonb(t) AS row FROM "timesheet_periods" t
WHERE t."workspaceId" = :workspace_id
  AND (t."userId" = :user_id OR t."approvedById" = :user_id);

SELECT to_jsonb(t) - 'tokenHash' AS row FROM "workspace_invitations" t
WHERE t."workspaceId" = :workspace_id
  AND (lower(t."email") = lower(:email)
       OR t."createdByKey" IN (:user_id, :keycloak_sub)
       OR t."acceptedByKey" IN (:user_id, :keycloak_sub));

SELECT to_jsonb(t) AS row FROM "internal_approvals" t
WHERE t."workspaceId" = :workspace_id AND t."approverId" = :user_id;
```

`organizations`, `organization_contacts`, `contacts`, and `projects` can also
contain a person's creator/assignment link. Add these narrow reads when the
request covers work authored by the person, but review them for other people's
data before release:

```sql
SELECT to_jsonb(t) AS row FROM "organizations" t
WHERE t."workspaceId" = :workspace_id AND t."createdById" = :user_id;
SELECT to_jsonb(t) AS row FROM "organization_contacts" t
WHERE t."workspaceId" = :workspace_id AND t."createdById" = :user_id;
SELECT to_jsonb(t) - 'invitationToken' AS row FROM "contacts" t
WHERE t."workspaceId" = :workspace_id AND t."createdById" = :user_id;
```

`system_config` and `email_config` are global application configuration, not
customer-scoped tables (`backend/prisma/schema.prisma:672-698 @ c9c016c`). Do
not export them. `email_config.smtpPassword` is a credential. Redis session or
cache key names for a customer are NOT FOUND in this repository; do not claim a
Redis export or purge without an owner-approved key inventory.

### Files and object storage

The hosted compose stack points `MINIO_*` configuration at shared Garage S3;
self-host uses the same MinIO service abstraction and the configured bucket
name (`infrastructure/docker/docker-compose.yml:91-126 @ c9c016c`,
`docker-compose.selfhost.yml:72-80 @ c9c016c`,
`backend/src/documents/minio.service.ts:21-54 @ c9c016c`). Export only metadata
from `documents` plus the bytes for that workspace's `s3Bucket`/`s3Key` objects.
Document keys are generated under `projects/<project-id>/...` or
`unassigned/...` (`backend/src/documents/documents.service.ts:62-85,277-302 @
c9c016c`).

Two additional PDF object families have no Prisma row: accepted quote PDFs use
`quotes/<workspace-id>/<quote-id>/v<version>/<file>.pdf`
(`backend/src/quotes/quote-federation.util.ts:222-231 @ c9c016c`), and draft
invoice previews use `time-tracking/drafts/<workspace-id>/<external-ref>.pdf`
(`backend/src/time-tracking/billing/invoice-pdf.service.ts:15-38 @ c9c016c`).
List and export those exact prefixes through the object-store control plane.
The repository contains no ICS/ical feed, generic attachment store, certificate
store, or signed-legal-document model: NOT FOUND in `backend/src` and
`backend/prisma` at `c9c016c`.

### Redactions and isolation

Before delivery, remove `users.password`, PAT `tokenHash`, invitation
`tokenHash`, contact `invitationToken`, webhook `secret`, and any nested
token/key/password material in JSON (`metadata`, `details`, `payload`,
`actions`, `conditions`, and `sourceRef`). Never include `email_config`, its
SMTP password, database/Redis/MinIO credentials, presigned URLs, or another
workspace's rows. `time_entries.costRateApplied` and `billing_rates.costRate`
are internal margin data and are not client-visible by code comments
(`backend/prisma/schema.prisma:1130-1223 @ c9c016c`); release them only when
the approved export scope requires them.

## DELETION

Run the export and obtain its checksum/receipt first. Revoke access before
removing data. Project-Ops can revoke local PATs and memberships, but the
repository does not implement Keycloak session revocation; external IdP logout
is NOT FOUND and must be handled by the identity owner.

### What is kept

- `internal_approvals` is append-only in the application and its `projectId`
  and `approverId` foreign keys are `ON DELETE RESTRICT`; the repository says
  this preserves the approval audit trail (`docs/internal-approvals.md:42-52 @
  c9c016c`, `backend/prisma/schema.prisma:1294-1312 @ c9c016c`). Keep it unless
  Aaron approves a legal-hold/retention exception and a replacement record
  owner is defined.
- `audit_logs` is the audit trail. Its project/user foreign keys are
  `ON DELETE SET NULL`, so a deletion may retain the audit row with those links
  cleared (`backend/prisma/schema.prisma:639-669 @ c9c016c`; migration FK rules
  at `backend/prisma/migrations/20260603051018_suite_tenancy_foundation/migration.sql:801-805
  @ c9c016c`). Whether law or policy requires a retention period is NOT FOUND.
- Signed legal documents, certificates, and an accounting/legal retention
  schedule are NOT FOUND. The only PDFs found are generic uploads, accepted
  quote PDFs, and draft invoice previews. Do not label any of them “signed” or
  retain them for a legal reason without Aaron's decision. Billed/locked time
  entries are immutable by application invariant, but a legal retention rule is
  NOT FOUND (`backend/prisma/schema.prisma:1120-1158 @ c9c016c`).

### Organization/workspace deletion order

The following is the child-first order. Every SQL statement is marked as a
write. Do not run these statements from an application session with a
workspace RLS context unless the authorized deletion procedure has been tested
for the database role. Foreign-key rules are from
`backend/prisma/schema.prisma` and the original FK migration at
`backend/prisma/migrations/20260603051018_suite_tenancy_foundation/migration.sql:744-843`,
both `c9c016c`.

The ordering follows these concrete rules: workspace deletion cascades only to
`memberships` and `workspace_invitations`; project deletion cascades to
`documents`, `comments`, `tasks`, and `approvals`; task deletion cascades to
`task_comments`, `task_dependencies`, and subtasks; webhook endpoint deletion
cascades deliveries; organization deletion cascades organization contacts;
contact/organization links and audit/agent/triage project links are
`SET NULL`; `time_entries.projectId` and internal approval project/user links
are `RESTRICT`; and user-authored rows with required user foreign keys are
`RESTRICT`. These rules are evidenced by
`backend/prisma/schema.prisma:202-214,330-487,489-669,700-805,943-1000,1031-1056,1130-1312
@ c9c016c` and the migration FK declarations cited above.

```sql
-- WRITE: run only inside a transaction after the export ran.
BEGIN;
-- WRITE: run only inside a transaction after the export ran.
UPDATE "workspaces" SET "status" = 'deleting'
WHERE "id" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
UPDATE "personal_access_tokens" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "workspaceId" = :workspace_id AND "revokedAt" IS NULL;
-- WRITE: run only inside a transaction after the export ran.
UPDATE "personal_access_tokens" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "workspaceId" IS NULL
  AND "revokedAt" IS NULL
  AND "userId" IN (
    SELECT u."id" FROM "users" u
    JOIN "memberships" m ON m."userKey" = COALESCE(u."keycloakId", u."id")
    WHERE m."workspaceId" = :workspace_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM "memberships" other_m
    JOIN "users" other_u
      ON other_m."userKey" = COALESCE(other_u."keycloakId", other_u."id")
    WHERE other_u."id" = "personal_access_tokens"."userId"
      AND other_m."workspaceId" <> :workspace_id
      AND other_m."status" = 'ACTIVE'
  );
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "memberships" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "workspace_invitations" WHERE "workspaceId" = :workspace_id;

-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "webhook_deliveries" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "webhook_endpoints" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "notifications" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "saved_views" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "custom_field_definitions" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "automation_rules" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "approvals" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "triage_proposals" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "agent_events" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "task_dependencies" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "task_comments" WHERE "workspaceId" = :workspace_id;

-- Time entries restrict project deletion. If accounting retention says KEEP,
-- stop here and get the retention decision before deleting projects.
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "time_entries" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "timesheet_periods" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "billing_rates" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "comments" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "documents" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "tasks" WHERE "workspaceId" = :workspace_id;

-- Internal approvals are retained by default and therefore deliberately block
-- deletion of their referenced projects/users. Do not delete them here.
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "projects"
WHERE "workspaceId" = :workspace_id
  AND NOT EXISTS (
    SELECT 1 FROM "internal_approvals" ia
    WHERE ia."projectId" = "projects"."id"
  );
-- WRITE: run only inside a transaction after the export ran.
UPDATE "contacts" SET "organizationId" = NULL
WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "organization_contacts" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "contacts" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "organizations" WHERE "workspaceId" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
DELETE FROM "workspaces" WHERE "id" = :workspace_id;
-- WRITE: run only inside a transaction after the export ran.
COMMIT;
```

`WRITE: run only inside a transaction after the export ran.` Before the
database transaction, remove only the object keys returned by the document
export and the two workspace-prefixed PDF families above. Object
deletion is outside the PostgreSQL transaction in the implementation
(`backend/src/documents/documents.service.ts:17-23,212-225 @ c9c016c`); record
the object-store deletion receipt and stop if the inventory cannot be made
complete. Do not issue a bucket-wide delete.

If internal approvals or accounting rows must be removed, stop and get a
retention/legal decision first. The repository has no safe cascade for them:
`internal_approvals` restricts project/user deletion, and `time_entries`
restricts project/user deletion (`backend/prisma/schema.prisma:1130-1169,1294-1308
@ c9c016c`).

### Person deletion order

For structured identity erasure, use the dry-run-first
[PO-ERASE-1 operator command](person-erasure.md). It retains the user id as an
anonymized tombstone, preserves work and money records, and records one ledger
entry. The SQL below remains the workspace access-revocation/deactivation path.

Person deletion is not the same as workspace deletion because `users` is global
and a person may belong to other workspaces. First revoke access for every
workspace being deleted, and for a global person request revoke all PATs.

When the workspace AND the person's `users` row both stay (a workspace-only
removal, or a person who is only deactivated), the membership row is NOT
deleted. It is kept as a REVOKED tombstone, exactly as the application's own
removal path does (`endWorkspaceMembership`,
`backend/src/auth/pat/pat.service.ts`): every sign-in and seeding path refuses
to re-seat a person who has a REVOKED row, and `revokedAt` is the fence that an
older invitation or a replayed provisioning ADD is checked against. When
neither the local id nor the IdP subject has a membership row yet, the sequence
below INSERTs a stamped REVOKED tombstone for the canonical (subject) key rather
than updating nothing — exactly as the application's own removal path does for a
subject with no row (`backend/src/provisioning/provisioning.service.ts`) — so a
later sign-in or seed cannot create an ACTIVE membership. Deleting the row
erases that tombstone, and the person's next sign-in can seat them again. Membership rows are deleted only when the workspace itself is deleted
(the organization/workspace order above) or when the `users` row itself is
hard-deleted under an approved erasure. The operator-controlled sequence is:

```sql
-- WRITE: run only inside a transaction after the export ran.
BEGIN;
-- WRITE: run only inside a transaction after the export ran.
UPDATE "personal_access_tokens" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "userId" = :user_id AND "revokedAt" IS NULL;
-- WRITE: lock the membership row(s) first, so the stamp below is read after any lock wait.
SELECT "userKey" FROM "memberships"
WHERE "workspaceId" = :workspace_id
  AND "userKey" IN (:user_id, :keycloak_sub)
FOR UPDATE;
-- WRITE: keep a REVOKED tombstone stamped from the DATABASE clock in UTC; the fence only moves forward.
UPDATE "memberships"
SET "status" = 'REVOKED',
    "isDefault" = false,
    "revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC'))
WHERE "workspaceId" = :workspace_id
  AND "userKey" IN (:user_id, :keycloak_sub);
-- WRITE: if NEITHER key had a row the UPDATE above revoked nothing, and a later
-- sign-in or seed could seat the person again. Leave a stamped REVOKED tombstone
-- for the canonical key (the IdP subject, the same key MembershipService and the
-- app's own removal path use). ON CONFLICT keeps the fence moving forward
-- (GREATEST), never back; the columns and clock match the application's tombstone
-- insert (backend/src/provisioning/provisioning.service.ts).
INSERT INTO "memberships" ("userKey", "workspaceId", role, status, "isDefault", "revokedAt", "createdAt")
VALUES (:keycloak_sub, :workspace_id, 'GUEST'::"WorkspaceRole", 'REVOKED'::"MembershipStatus", false,
        (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))
ON CONFLICT ("userKey", "workspaceId") DO UPDATE
SET "status" = 'REVOKED',
    "isDefault" = false,
    "revokedAt" = GREATEST("memberships"."revokedAt", excluded."revokedAt");
-- WRITE: an invitation still pending for the person in this workspace is not a way back.
UPDATE "workspace_invitations" SET "status" = 'revoked'
WHERE "workspaceId" = :workspace_id
  AND "email" = lower(:email)
  AND "status" = 'pending';
-- WRITE: run only inside a transaction after the export ran.
COMMIT;
```

Never write `"status" = 'REVOKED'` by hand without that `"revokedAt"` line: a
REVOKED row with no stamp refuses every later re-add until a repeat removal
stamps it, and a stamp taken from anything but the database clock can be older
than an invitation issued before it.

For a global person deletion only, after all workspace memberships have been
handled and after the retention decision, use this separate write to disable
the global identity. Do not run it for a workspace-only removal:

```sql
-- WRITE: run only inside a transaction after the export ran.
BEGIN;
-- WRITE: run only inside a transaction after the export ran.
UPDATE "users" SET "isActive" = false
WHERE "id" = :user_id;
-- WRITE: run only inside a transaction after the export ran.
COMMIT;
```

Do not hard-delete `users` as a routine step. The schema has required/restrict
links from projects, documents, comments, tasks, task comments, time entries,
timesheet periods, billing rates, organizations, contacts, organization
contacts, and internal approvals. Deleting those rows can erase other people's
work; setting the nullable `userId` links to NULL is only possible for the
specific nullable relations in the schema. PO-ERASE-1 provides in-place
anonymization with the retention boundaries documented in its runbook. A hard
delete still requires Aaron to choose whether authored/shared work, billed time,
audit logs, and internal approvals are retained, deleted, or anonymized by a
separate approved migration.

For a person request, storage removal is limited to `documents` where
`uploadedById = :user_id` plus any quote/invoice object keys proven to contain
the person's workspace and approved for deletion. Never infer an object key
from a person's email. After approved deletion, run read-back checks.

### Read-back checks

For an organization deletion, each table expected to be empty must return
`empty = true`; run one check per table, not a database-wide count. Kept audit
and internal-approval rows are checked separately and are expected to remain.

```sql
SELECT count(*) = 0 AS empty FROM "memberships" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "workspace_invitations" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "organizations" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "organization_contacts" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "contacts" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "projects" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "documents" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "comments" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "tasks" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "task_comments" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "task_dependencies" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "notifications" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "saved_views" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "custom_field_definitions" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "automation_rules" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "webhook_endpoints" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "webhook_deliveries" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "approvals" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "agent_events" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "triage_proposals" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "time_entries" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "timesheet_periods" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "billing_rates" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "personal_access_tokens" WHERE "workspaceId" = :workspace_id;
SELECT count(*) = 0 AS empty FROM "workspaces" WHERE "id" = :workspace_id;

-- Kept by default: record the count and retention decision, do not expect zero.
SELECT count(*) AS retained_audit_rows FROM "audit_logs"
WHERE "workspaceId" = :workspace_id;
SELECT count(*) AS retained_internal_approval_rows FROM "internal_approvals"
WHERE "workspaceId" = :workspace_id;
```

For a person request, the read-back must show zero for the person's PATs and
target-workspace memberships, and no remaining `documents.uploadedById` rows
or other rows explicitly approved for removal. A zero count in `users` is not a
valid success criterion unless the cross-workspace and foreign-key preflight
proved that the global identity was approved for hard deletion.
