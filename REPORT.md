# POREM-FU-H: provisioning member ADD takes an optional role

Branch agent/corporal-qwen/a4077bba, base main head 838141f. One commit:
- d922769 POREM-FU-H: optional role on the provisioning member ADD route

(1) AddProvisionedMemberDto (provision-workspace.dto.ts:141) gains an
optional role: @IsOptional() @IsEnum(WorkspaceRole). The route uses the
global ValidationPipe (whitelist + forbidNonWhitelisted), so a role
outside the enum (e.g. "SUPERUSER") is a 400; eventAt untouched.

(2) ProvisioningService.addMember (provisioning.service.ts:171) takes
role: WorkspaceRole = WorkspaceRole.OWNER and passes it to the shared
writer, renamed applyMembership / writeMembership (was *OwnerMembership).
CREATE and REVOKED-revival write the sent role; the audit detail and
log line carry it. ACTIVE and SUSPENDED rows are left exactly as they
are whatever role is sent: no silent promotion or demotion through
this route (doc comment says so). setOwner and the upsert keep using
OWNER. No schema change, no migration.

(3) Controller (provisioning.controller.ts:166-197): ApiOperation
summary and doc block say the role is optional and defaults to OWNER,
a 400 is documented; a body without a role behaves exactly as before.

Tests (provisioning.spec.ts, POREM-FU-H block): (a) ADD role VIEWER,
no membership -> ACTIVE VIEWER row, audit to: VIEWER; (b) ADD no role
-> ACTIVE OWNER (pinned); (c) role SUPERUSER -> 400, nothing written;
(d) REVOKED tombstone + role MEMBER -> flipped to ACTIVE MEMBER, audit
from: REVOKED to: MEMBER; (e) ACTIVE ADMIN row + role VIEWER -> left
as ADMIN, no audit row.

Verification (host, node 22.23.3; npm ci + npx prisma generate):
- FAIL proof (fix files restored to 838141f, new spec kept): 3 failed
  (a, d, e), 73 skipped, 2 passed ((b), (c); (c) 400s on main)
- provisioning specs on the fix: 3/3 suites, 91/91 tests pass
- FULL unit suite (npm test -- --ci --runInBand): 183/183 suites,
  3343/3343 tests pass (147.6s)
- npm run build: OK; eslint over src/apps/libs/test: OK

Left / for Aaron: nothing. The Ops-Center side (MEMBER_CONTRACTS
sending a role) is a later lane; until then behaviour is unchanged.
