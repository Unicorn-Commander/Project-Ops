# PO-CONFIG-2: warn once on an unrecognised ENTITLEMENTS_FAIL_OPEN value

Branch agent/corporal-qwen/cb31aefa, base main head 30e094d. One commit,
subject starts "PO-CONFIG-2:". Config only: no decision changes, fail-closed
stays the default, no migration, no network.

entitlements.client.ts: entitlementsFailOpen(getEnv, logger?) now logs ONE
warning per process (module-level flag; __resetFailOpenWarningForTests
re-arms it in specs) when PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN is set (non-
empty after trim) and is neither a truthy() true word nor a clear false word
("0"/"false"/"no"/"off", case-insensitive). The warning names the variable,
says it is treated as false, and echoes at most the first 16 characters of
the value. truthy() is reused unchanged; the returned boolean is unchanged.

Callers: auth.service.ts resolveSsoAccess builds one entLogger shim (same
shape the resolveEntitlement call already used) and passes it to
entitlementsFailOpen, so the warning lands in the app logger.
boot-controls.ts buildProjectOpsControls passes a silent logger to stay a
pure builder; its own boot WARN for unrecognized values is untouched.

Tests (entitlements.client.spec.ts, new describe): (a) "ture" -> false AND
one warning naming PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN; (b) true/1/yes/on ->
true, no warning; (c) false/0/no/off/blank/unset -> false, no warning;
(d) two reads of "ture" -> still one warning; (e) at most 16 value chars
echoed.

Verification (host, node 22.22.1; npm ci + npx prisma generate):
- FAIL proof (entitlements.client.ts restored to main, console.warn spy):
  "ture" gives 0 warnings (Expected 1, Received 0).
- The three entitlements/boot-controls specs in ONE jest process: 3/3
  suites, 65/65 tests pass.
- FULL unit suite (npm test -- --ci --runInBand, 6 GB heap): 183/183
  suites, 3385/3385 tests pass.
- npx tsc --noEmit -p tsconfig.json (backend): OK. npx eslint over the
  four touched files --max-warnings 0: OK. npm run build: OK.

Left / for Aaron: nothing.
