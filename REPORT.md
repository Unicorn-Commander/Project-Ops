# PO-157-P3s: sign-in limiter atomic claim, IPv6 /64, ip:port hops

Branch agent/corporal-qwen/bf10c5ba, base main head 0731840. One commit,
subject starts "PO-157-P3s:". No schema change, no migration.

(1) Check-then-record race (login-attempt-limiter.ts, auth.service.ts):
LoginAttemptLimiter.claimAttempt(email, clientIp) does the existing prune
plus the existing atomic upsert (same window-reset CASE) with
RETURNING "attempts" and throws the same 429
(LOGIN_ACCOUNT_LIMIT_MESSAGE) when the returned count is >
LOGIN_ACCOUNT_MAX_ATTEMPTS. login() calls claimAttempt INSTEAD of
assertAllowed at the top and drops both recordFailure calls; the reset()
on success stays, so only failures stay counted. grep: auth.service.ts
was the only caller of assertAllowed/recordFailure, so BOTH WERE DELETED
(claimAttempt + reset remain). Class doc comment updated.

(2) IPv6 /64: clientBucket(ip), exported from
common/guards/principal-throttler.guard.ts, maps an IPv6 address to its
/64 (first four hextets of the fully expanded address, e.g.
"2001:db8:0:1::/64"); anything else (IPv4, 'unknown') passes through.
getTracker now returns ip:${clientBucket(resolveClientIp(req))} and
loginAccountKey hashes the bucket, so the per-IP throttler and the
per-account limiter share the one helper. IPv4 keys are byte-identical
to before (pinned by a test).

(3) normalizeIp (principal-throttler.guard.ts): "::ffff:rest" is now
returned only when isIP(rest) === 4; a hop written "1.2.3.4:51234" or
"[2001:db8::1]:443" is parsed to its address before isIP. The
right-to-left trust walk and the CF-Connecting-IP rule are untouched.

Tests (auth.service.login.spec.ts, principal-throttler.guard.spec.ts):
(a) prisma fake whose upsert ... RETURNING answers attempts = MAX+1:
login answers 429, bcrypt.compare never called (bcrypt is spied through
a pass-through jest.mock because its ESM namespace is read only);
(b) a success after failures claims (prune runs) then issues the reset
DELETE; (c) loginAccountKey: 2001:db8::1 and 2001:db8::ffff share a
key, 2001:db8:0:1::1 differs, IPv4 and 'unknown' unchanged;
(d) XFF hop "198.51.100.9:4444" resolves to 198.51.100.9, and
"[2001:db8::1]:443" to 2001:db8::1; (e) "::ffff:not-an-ip" is
unparseable (walk stops at the nearest trusted hop) while
"::ffff:198.51.100.9" still parses; plus clientBucket/tracker /64
pinning. Existing specs pass with the limiter fake moved to the new
claim contract (claim/reset instead of check/failure).

Verification (host, node 22.22.1; npm ci + npx prisma generate):
- FAIL proof (source files restored to main, new specs kept): the two
  spec files give 12 failed, 2 passed.
- Both spec files on the fix: 2/2 suites, 28/28 tests pass.
- FULL unit suite (npm test -- --ci --runInBand): 183/183 suites,
  3349/3349 tests pass (124.3s).
- npx eslint over the five touched files --max-warnings 0: OK;
  npm run build: OK.

Left / for Aaron: nothing. The 429 threshold shifts by design: the
11th parallel claim from one (email, bucket) is refused instead of
main's racy "N parallel all pass"; per-(email, IP) verdicts per window
stay at LOGIN_ACCOUNT_MAX_ATTEMPTS.

SEND BACK ROUND 2 (tests only; CI run 14872 TS2339):
- tests/integration/batch-b3/login-attempt-limiter.integration.test.ts:
  the two prune tests now call claimAttempt instead of the deleted
  recordFailure (same prune runs first, fresh (email, IP) pairs, so the
  prune assertions hold unchanged). grep over ALL of backend/ (src and
  tests): no other caller of assertAllowed/recordFailure exists; the
  only remaining mention is the class doc comment in
  login-attempt-limiter.ts (history text, file untouched per review).
- Same file, "11 failures from IP A block IP A": attempts assertion
  MAX -> MAX + 2 (still strict equality, not weakened). Under the
  approved claim-first contract a 429 refusal also consumes its claim
  (only a success resets), so the row deterministically holds MAX + 2
  after the sequence (1 + 10 loop + 1 ADA variant). CI never saw this:
  the suite failed to compile before it could run.
- Verified on the host: npx tsc --noEmit -p tsconfig.json OK (note:
  backend/tsconfig.json includes only src/**, so CI caught TS2339 via
  ts-jest, not tsc); the integration file via CI's exact jest command
  against a real PostgreSQL (pgserver 16, Unix socket only, scratch db
  project_ops_bf10c5ba, prisma db push + the 13 CI migrations + the
  three CI seeds, project_ops_app NOBYPASSRLS): 7/7 pass, twice; both
  spec files 28/28; FULL unit suite 183/183 suites, 3354/3354 tests;
  eslint on the touched file --max-warnings 0 OK.
- provisioning.spec.ts is FLAKY on main (same-millisecond remove+add
  hits the strict revokedAt < eventAt fence): 4/6 failures on a clean
  HEAD without this change. Unrelated; not touched.
