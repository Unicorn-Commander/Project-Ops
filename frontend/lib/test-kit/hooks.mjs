// Module customization hooks for the test kit (see register.mjs).
// Registered by `npm test`; harmless for the plain node:test files, which
// never import .tsx or "@/".
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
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
]);

// Stubbed by RESOLVED FILE, because the app modules import each other
// relatively (`import api from './api'`), not only through "@/".
const FRONTEND_ROOT = path.resolve(HOOK_DIR, "../..");
const STUBBED_TARGETS = new Map([
  [path.join(FRONTEND_ROOT, "lib", "api.ts"), path.join(STUB_DIR, "api.ts")],
  [
    path.join(FRONTEND_ROOT, "components", "workspace-provider.tsx"),
    path.join(STUB_DIR, "workspace-provider.ts"),
  ],
  [
    path.join(FRONTEND_ROOT, "components", "client-provider.tsx"),
    path.join(STUB_DIR, "client-provider.ts"),
  ],
]);

// Render tests touch a per-PID marker file (see render.ts
// enableRenderStubs) before (dynamic-)importing any component; the rest of
// the suite keeps the REAL modules: some legacy tests drive the real axios
// instance with their own transports and must not be re-pointed at the
// stub. The hook runs on its own thread and sees only an env snapshot, so
// the flag is a FILE, keyed by PID - and each test file is its own process.
const STUB_MARKER = path.join(os.tmpdir(), `po-render-stubs-${process.pid}`);

function stubsEnabled() {
  return existsSync(STUB_MARKER);
}

function toStub(file) {
  if (!stubsEnabled()) return pathToFileURL(file).href;
  const target = STUBBED_TARGETS.get(file);
  return target ? pathToFileURL(target).href : pathToFileURL(file).href;
}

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
    const file = resolveFile(path.join(FRONTEND_ROOT, specifier.slice(2)));
    if (file) return { url: toStub(file), shortCircuit: true };
    return nextResolve(specifier, context);
  }
  if (
    specifier.startsWith(".") &&
    context.parentURL?.startsWith("file:") &&
    !path.dirname(fileURLToPath(context.parentURL)).includes("node_modules")
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    if (!/\.[cm]?[jt]sx?$/.test(specifier)) {
      const file = resolveFile(path.resolve(parentDir, specifier));
      if (file) return { url: toStub(file), shortCircuit: true };
    } else {
      // Extension-full relative import (e.g. "./effective-role.ts"): still
      // route through the target stubs so './api' with an extension is caught.
      const direct = path.resolve(parentDir, specifier);
      if (stubsEnabled() && STUBBED_TARGETS.has(direct)) {
        return { url: toStub(direct), shortCircuit: true };
      }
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
