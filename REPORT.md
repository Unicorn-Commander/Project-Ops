# Task 508fad37: PO-LR-3 batch (F92-16 caps, ToolError, router tracing, CSV 400 headers)

Draft - updated as items land. Four commits, one per item, on
agent/corporal-qwen/508fad37 (base main). No migration, no auth/tenancy/
billing changes.

## Item 1 - F92-16 remaining size caps
- audit.service.ts findByProject (~:192) and findByResource (~:214): add
  `take` with a module cap constant, ordering kept.
- mcp.service.ts create_automation inputSchema: `.max(50)` on conditions
  and actions arrays.
- documents.controller.ts findAll (~:296): clamp limit like the sibling
  pattern (agents.controller.ts:76 Math.min(Math.max(limit,1),200)).
- Tests: over-cap input refused or clamped.

## Item 2 - PO-154-P3 ToolError for MCP tool-authored errors
- New `ToolError extends Error` (backend/src/mcp/tool-error.ts).
- mcp.tools.ts: tool-authored `throw new Error(...)` -> `throw new
  ToolError(...)` (messages byte-identical).
- mcp.service.ts mapper: pass ToolError through, everything else gets the
  existing generic `{ error: 'internal error', ref }`; drop the
  isToolAuthoredError heuristic.
- Tests: ToolError message reaches caller; plain Error with vendor text
  does not.

## Item 3 - PO-157-G-2 router transition tracing hook
- Verified @sentry/nextjs@10.75.2 exports captureRouterTransitionStart on
  the client entry (build/types/client/index.d.ts:8, re-exported by
  index.client.js). Add the one-line export to
  frontend/instrumentation-client.ts. No sample-rate/scrubbing change.

## Item 4 - PO-DOS-L3 over-cap CSV export headers
- reports.controller.ts exportCsv: move Content-Type/Content-Disposition
  from @Header decorators to res.setHeader after the rows are ready, so
  the 400 over MAX_EXPORT_ROWS is plain JSON, not an attachment.
- New reports.controller.spec.ts: over-cap -> 400, no Content-Disposition;
  under cap -> text/csv attachment headers.
- Frontend check: time-tracking-api.ts exportTimeEntriesCsv + dashboard
  time page.tsx:218 shows `e?.response?.data?.message` in the failure
  toast, so the 400 message reaches the user. No frontend change needed.

## Verification
- backend: npx tsc --noEmit; eslint touched files --max-warnings 0; jest
  on touched specs. Revert proofs for 1, 2, 4.
- frontend: npm test (node --test), npx tsc --noEmit.

## Left / decisions
- (fill in)
