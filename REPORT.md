# REPORT 9602229e (corporal-qwen, PO-PLAN-REPLAY-1 + PO-VALPIPE-FU-1)

Base main d395f8f. Commits: 8df8155 (ITEM 2 code+tests), then this report.

## ITEM 1 PO-PLAN-REPLAY-1: SKIPPED (no column; see Left for Kit)

No plan/entitlements storage exists on main:
- backend/prisma/schema.prisma:189-211 Workspace: no plan_tier column;
  entitlementCache (:202) is Json? "offline/dedicated only", unused in src.
- backend/src/provisioning/dto/provision-workspace.dto.ts:51-54: plan and
  entitlements accepted only so the body validates; "no column".
- provisioning.controller.ts:128-135 passes no plan fields to the service.
  Brief: no column means SKIP, no migration. Owner/membership code on the
  replay path untouched.

## ITEM 2 PO-VALPIPE-FU-1: mostly fixed on main; tail completed

Already on main (verified): strict-boolean.ts helper; @StrictBoolean on every
@IsBoolean DTO field except one (automations, users, contacts, documents,
agents, webhooks, projects, email, tasks, time-tracking, orgs, notifications,
custom-fields, comments, saved-views, quotes). Excluded: env.validation.ts
(env, own ToBoolean), query-notifications (@IsBooleanString). Automation
enabled and SetBillableDto.billable are covered by strict-boolean.spec.ts;
automation-validation-pipe.spec.ts:126-131 already documents the new 400.
Change (8df8155): invite-client.dto.ts:11 @StrictBoolean() on sendEmail (the
last bare field); new strict-boolean-fu3.spec.ts (9 tests): sendEmail and
CreateEmailConfigDto.smtpSecure/isEnabled: 'not-a-bool' and 'true' -> 400,
real booleans accepted, under the shared production pipe options.

## Verification

- npm ci in backend/ (once), then npm test -- <spec> --runInBand:
  strict-boolean-fu3.spec.ts -> Suites 1 passed, Tests 9 passed, 9 total.
  strict-boolean + fu2A + fu2B + automation-validation-pipe -> Suites 4
  passed, Tests 56 passed, 56 total.
- npx eslint <changed files> --max-warnings 0: clean.
- npx tsc --noEmit -p tsconfig.json: clean.

## Left for Kit

- ITEM 1 needs a plan_tier/entitlements column + migration, then wiring in
  provisioning.controller.ts create and provisioning.service apply().
- Pre-existing: under enableImplicitConversion class-transformer skips
  @Transform for absent keys, so the email-config useTLS/enabled alias never
  fills an absent smtpSecure/isEnabled (email-config.dto.ts:27,55). Pinned
  as-is in the new spec; fixing the alias is a separate item.
