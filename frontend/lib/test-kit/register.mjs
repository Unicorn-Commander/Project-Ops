// PO-ROLE-UI-1 P3-b (send-back): the role tests must RENDER the real
// components, not grep their source. Node cannot import .tsx and cannot
// resolve the "@/" alias, so `npm test` registers this before the runner:
// hooks.mjs resolves "@/..." and extension-less relative imports and
// transpiles .tsx with the repo's own TypeScript; the stubs/ modules replace
// the Next-only imports (Link, router) and the two context providers + the
// axios instance at the import seam, so a test can drive role and API state.
import { register } from "node:module";

if (process.env.NODE_ENV === undefined) {
  // React needs the dev build for act() to do anything.
  process.env.NODE_ENV = "development";
}

register("./hooks.mjs", import.meta.url);
