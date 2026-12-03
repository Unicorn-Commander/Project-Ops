# Task 508fad37: PO-LR-3 batch (F92-16, ToolError, router tracing, CSV 400)

Branch agent/corporal-qwen/508fad37 (base main). One commit per item plus
the draft report. No migration, no auth/tenancy/billing change.

## What changed
- 272730a F92-16: audit.service.ts findByProject/findByResource take
  AUDIT_READ_PAGE_CAP (500, newest-first, ordering kept); mcp.service.ts
  create_automation conditions/actions get .max(50); documents.controller.ts
  findAll clamps limit with the sibling clampLimit helper. Tests:
  audit.service.spec.ts, mcp-service-gating.spec.ts (51 refused, 50 ok),
  new documents.list-limit.spec.ts (limit=100000 -> take 100, supertest).
- 38dffbd PO-154-P3: new mcp/tool-error.ts ToolError extends Error; all 145
  tool-authored throws in mcp.tools.ts use it (messages unchanged, five
  re-wrapped by prettier); mcp.service.ts passes ToolError through, every
  other error keeps the generic { error: 'internal error', ref };
  isToolAuthoredError heuristic deleted.
- 826c6ff PO-157-G-2: instrumentation-client.ts exports
  onRouterTransitionStart = Sentry.captureRouterTransitionStart (verified
  exported by @sentry/nextjs@10.75.2 client entry). New source-level test
  lib/router-transition-tracing.test.ts.
- f55800a PO-DOS-L3: reports.controller.ts exportCsv sets text/csv +
  Content-Disposition via @Res(passthrough) only after rows are ready; the
  over-MAX_EXPORT_ROWS 400 is plain JSON. New reports.controller.spec.ts.
  Frontend dashboard/time page.tsx toast already shows
  e?.response?.data?.message, so the 400 text reaches the user.

## Verification (host)
- backend: tsc --noEmit clean; eslint all src --max-warnings 0 clean;
  npm run build OK; jest --ci --runInBand: 183 suites, 3323 tests passed.
- frontend: tsc --noEmit clean; npm run lint exit 0 (77 pre-existing
  warnings); npm run build exit 0. New test passes under node --test via
  tsx; this host's node 22.22.1 lacks TypeScript support so every
  lib/*.test.ts fails here pre-existing; CI's node 22 runs them.
- Revert proofs: stashing each source change fails its new tests - audit
  spec compile error, documents over-cap clamp fails, 51-entry schema test
  fails, ToolError swallowed + plain vendor Error leaks (2 fails), over-cap
  400 carries Content-Disposition again (1 fail).

## Left / decisions for Aaron
- Nothing skipped. Bare `new Error` from non-tool services now gets the
  generic MCP message (intended tightening); no spec depended on it.
