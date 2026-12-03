// Test-only ESM resolve hook (PO-PICK-FU-F13): the app's lib modules import
// each other extension-less (bundler style), which Node's built-in TypeScript
// stripping does not resolve. Registered from inside a test file via
// module.register(), this hook maps an extension-less relative specifier to
// the existing sibling .ts file so the REAL module chain (api.ts and its
// wrappers) loads under `node --experimental-strip-types --test`. It mocks
// nothing; HTTP is mocked separately in the test via an axios adapter.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL?.startsWith("file:") &&
    specifier.startsWith(".") &&
    !/\.[a-zA-Z]+$/.test(specifier)
  ) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) {
      return nextResolve(candidate.href, context);
    }
  }
  return nextResolve(specifier, context);
}
