# Project-Ops next production kit notes: 9f06c581..main

Date: 2026-12-08. Production base: 9f06c581 (the commit production has run
since 12-08, per the correction in
`docs/releases/2026-12-08-project-ops-production-after-532fbc09.md`).
Source: `git log --merges --first-parent 9f06c581..origin/main` (5 first-parent
merges, PR #252 through #256). File:line references are against origin/main
(4f37a88) at the time of writing. This range is frontend and docs only: no
backend, compose, Dockerfile or migration file is touched in it
(`git diff --name-status 9f06c581..origin/main`).

## 1. Merged PRs (number, one-line effect, risk tag)

- #252 - DOCS PO-RELNOTES-PROD: adds the production kit note for the prior
  range (docs/releases/2026-12-08-project-ops-production-after-532fbc09.md).
  An operator reads the note, nothing ships. [test-docs]
- #253 - DOCS: corrects that note's production base from 532fbc09 to the
  measured 25d5ec8 and rechecks its sections (merge commit 4f0e8e0). An
  operator reads the corrected note. [test-docs]
- #254 - FIX PO-OFFICE-PREVIEW-1: the document preview gets the short-lived
  presigned https URL for Office/Google viewers, which fetch the file
  themselves and cannot reach a blob: URL (frontend/lib/document-preview-url.ts:25,
  frontend/app/dashboard/documents/page.tsx:146). Customers see a working
  Office preview instead of a blank one. [ui]
- #255 - BATCH PO-ROUTES-1: removes the dead `/tasks/me` fallback call from
  the command palette (frontend/components/command-palette.tsx:152); the
  client-signup form shows a "Sign-up is closed" state only for the
  SELF_SIGNUP_DISABLED 404 and keeps the server's message for a bad invite
  (frontend/components/auth/client-signup-form.tsx:85,
  frontend/lib/client-signup-token.ts:75); the time, timesheets, utilization
  and billing pages show a full-page "time tracking is turned off" state when
  the operator flips TIME_TRACKING_ENABLED off (frontend/lib/time-tracking-off.tsx:19,
  frontend/app/dashboard/time/page.tsx:114); failed saved-view writes roll back
  and toast instead of failing silently (frontend/components/ui/list-toolbar.tsx:468).
  [ui] [sign-in]
- #256 - BATCH PO-SILENT-READS-1: failed reads that used to render as empty
  now say they failed: the My Tasks overdue card says "Could not load overdue
  tasks" (frontend/app/dashboard/my-tasks/page.tsx:548), the project detail
  deep-link toast "Could not open that task"
  (frontend/app/dashboard/projects/[id]/page.tsx:295),
  the create/edit task, contact, organization and project modals hint "Could
  not load ..." under their pickers
  (frontend/components/modals/create-task-modal.tsx:468),
  and the email-settings Save button stays disabled until the admin config
  load succeeds so a failed load can no longer overwrite the real SMTP config
  with form defaults (frontend/app/dashboard/settings/email/page.tsx:57).
  [ui]

## 2. MIGRATIONS

None. No file under backend/prisma/migrations is added, changed or removed in
9f06c581..origin/main (`git diff --name-status 9f06c581..origin/main`).
`prisma migrate deploy` has nothing new to apply for this kit.

## 3. NEW ENV NAMES

None. No os.environ, process.env or import.meta.env name is added, removed or
renamed in the range (grep of the added lines in
`git diff 9f06c581..origin/main` finds no env read; the range changes no
backend, compose or .env.example file).

Existing names this range merely reacts to, already in production since
25d5ec8, no operator action for this kit:

- `TIME_TRACKING_ENABLED` - feature flag, default ON; read at
  backend/src/common/workspace/feature-flags.ts:27; the new off-state UI
  (frontend/lib/time-tracking-off.tsx:19) matches the guard's 404 message, not
  the flag.
- `SELF_SIGNUP_DISABLED` - gates the client-signup POST, default OFF; read at
  backend/src/common/workspace/feature-flags.ts:77; the new closed-signup UI
  (frontend/lib/client-signup-token.ts:75) matches the guard's 404 body.

## 4. ROLLBACK NOTES

- No new migration, enum value or table in the range, so `prisma migrate
  deploy` cannot move forward with this kit; the database is unchanged by it.
- The range ships only the UI bundle (and two docs files). Rolling back the
  UI image to the 9f06c581 build restores the previous behaviour; nothing in
  the API or schema depends on the new code paths, because all of them are
  client-side handling of responses the old UI already received.
- The #254 preview path is the only one that changes a request shape: the
  browser now calls GET /documents/:id/download-url and reads `{ url }`
  (frontend/lib/upload-service.ts:133; the route returns it at
  backend/src/documents/documents.controller.ts:200) instead of a blob view
  for Office documents. That route and response shape already exist in
  9f06c581, so the rollback is still a UI-image swap; nothing new is written
  to storage.
- No new boot-time read of a new table: the app starts exactly as it did at
  9f06c581.
