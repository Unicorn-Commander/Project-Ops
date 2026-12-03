# PO-KEY-1 r2 (send-back round 2): PR #204, base head 33f02ad4

Branch agent/corporal-qwen/b5ed8931 (PR branch). Kept round 1 (hashed
contacts.invitationToken, audit scrub, tests (a)-(e)). Two commits:
- 14abd60 PO-KEY-1: hash the invite membership userKey; add tests f and g
- 51cdf49 PO-KEY-1: gate the raw-token fallback on the legacy shape

(1) inviteToPortal writes the provisional membership with userKey
invite:<sha256(token)> (contacts.service.ts:638-643); re-invite cleanup
deletes invite:<stored previous value> (column already holds the hash) at
contacts.service.ts:620-626. clientSignup looks up invite:<sha256(token)>
FIRST, falls back to invite:<token> only for the legacy shape, remembers the
matched key (matchedInviteKey), deleteMany consumes that same key
(auth.service.ts:1193-1214, 1296-1299). Generator: randomBytes(16).toString
('hex') at contacts.service.ts:595 (32 lowercase hex).

(2) Raw fallback (contact AND membership) runs ONLY for the legacy shape
/^[0-9a-f]{32}$/ (LEGACY_RAW_TOKEN_RE, client-invite.ts:27); a 64-hex hash
presented as a token gets only the hash lookup, which misses. Removable after
2026-12-17, once no pre-deploy invite is still unaccepted.

invite: userKey readers/writers:
- contacts.service.ts:595 mint; :620-626 cleanup; :638-643 upsert (changed)
- auth.service.ts:1202-1213 lookup + fallback; :1296-1299 deleteMany (changed)
- workspaces.service.ts:350,425,460,734: listMembers / setMemberPaused /
  removeMember prefix checks only (no change: no token in query or payload)
- capacity.service.ts:224,257 listActiveMembers: prefix filter (no change)
- identity-rekey.ts / users.service.ts:545 / pat.service.ts:388: no invite:
  prefix use (real user keys only)

Tests (client-invite.spec.ts): (f) stored 64-hex hash presented -> 404, no
user, hash lookup only; (g) upsert key invite:<sha256>, raw never written
(+ re-invite of a pre-deploy contact deletes invite:<raw>); (h) legacy invite
(raw column + invite:<raw>) signs up once, deleteMany consumes invite:<raw>;
(i) new invite consumes invite:<hash>.

Verification (host, node 22.23.3; npm ci + npx prisma generate, then
- FAIL proof on 33f02ad4 (fix files stashed back to 33f02ad4 state):
  (f) 1 failed, 19 skipped; (g) 1 failed, 19 skipped
- touched + existing auth/contacts specs: 14/14 suites, 188/188 tests pass
- FULL unit suite (CI command): 183/183 suites, 3338/3338 tests pass
- npm run build: OK; npx eslint "{src,apps,libs,test}/**/*.ts" --max-warnings
  0: OK

Left / for Aaron: nothing. No schema change, no migration; no push/PR.
