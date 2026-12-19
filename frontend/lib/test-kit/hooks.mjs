// Module customization hooks for the test kit (see register.mjs).
// Registered by `npm test`; harmless for the plain node:test files, which
// never import .tsx or "@/".
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const STUB_DIR = path.join(HOOK_DIR, "stubs");

// Import-seam stubs: the runtime substitutes these for the real modules.
// tsc still type-checks every consumer against the REAL module.
const STUBBED = new Map([
  ["next/link", path.join(STUB_DIR, "link.tsx")],
  ["next/navigation", path.join(STUB_DIR, "navigation.ts")],
  ["@/lib/api", path.join(STUB_DIR, "api.ts")],
  ["@/components/workspace-provider", path.join(STUB_DIR, "workspace-provider.ts")],
  ["@/components/client-provider", path.join(STUB_DIR, "client-provider.ts")],
]);

function resolveFile(base) {
  const candidates = [
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.mjs"),
  ];
  candidates.unshift(base);
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not there; keep looking
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (STUBBED.has(specifier)) {
    return { url: pathToFileURL(STUBBED.get(specifier)).href, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const root = path.resolve(HOOK_DIR, "../..");
    const file = resolveFile(path.join(root, specifier.slice(2)));
    if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
    return nextResolve(specifier, context);
  }
  if (
    specifier.startsWith(".") &&
    !/\.[cm]?[jt]sx?$/.test(specifier) &&
    context.parentURL?.startsWith("file:")
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    if (!parentDir.includes("node_modules")) {
      const file = resolveFile(path.resolve(parentDir, specifier));
      if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (
    url.startsWith("file:") &&
    /\.(ts|tsx)$/.test(url) &&
    !url.includes("node_modules")
  ) {
    // Transpile project .ts / .tsx here instead of leaving .ts to Node's
    // built-in stripper: some Node builds are compiled WITHOUT TypeScript
    // support (ERR_NO_TYPESCRIPT), and .tsx is never supported natively.
    const filename = fileURLToPath(url);
    const source = readFileSync(filename, "utf8");
    const transpiled = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        esModuleInterop: true,
      },
    });
    return { format: "module", shortCircuit: true, source: transpiled.outputText };
  }
  return nextLoad(url, context);
}
