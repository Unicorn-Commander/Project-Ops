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
profiles merely created by this user are preserved. Hashed login windows stay.
