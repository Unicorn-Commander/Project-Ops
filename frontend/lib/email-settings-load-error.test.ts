import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (S4): the admin email-settings page loaded the config with a
// catch that only console.error'd, so a failed read left the form on its
// provider defaults with no hint, and Save would then overwrite the real
// config with those defaults. The fix tracks the load state, shows an error
// line with Retry, and keeps Save disabled until a load succeeds.
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(
    new URL("../app/dashboard/settings/email/page.tsx", import.meta.url),
  ),
  "utf8",
);

function loadConfigFn(): string {
  const start = source.indexOf("const loadConfig = useCallback");
  ok(start !== -1, "expected a loadConfig callback (Retry must reuse it)");
  const end = source.indexOf("}, [", start);
  ok(end !== -1, "unterminated loadConfig");
  return source.slice(start, end);
}

test("a failed config load is marked, not swallowed as defaults", () => {
  const fn = loadConfigFn();
  const catchAt = fn.indexOf("catch (error)");
  ok(catchAt !== -1, "expected loadConfig to keep its catch");
  ok(
    fn.slice(catchAt).includes('setConfigLoadState("FAILED")'),
    "the catch must mark the load FAILED (PO-SILENT-1 S4)",
  );
  const success = fn.slice(0, catchAt);
  ok(
    success.includes('setConfigLoadState("LOADED")'),
    "a successful load must mark LOADED, the only state that enables Save",
  );
});

test("the failure shows an error line with a working Retry", () => {
  const at = source.indexOf('configLoadState === "FAILED"');
  ok(at !== -1, "expected a failure branch in the render");
  const block = source.slice(at, at + 900);
  ok(
    block.includes("Could not load the saved email configuration"),
    "the failure line must say the config could not be loaded",
  );
  ok(/>\s*Retry\s*</.test(block), "the failure line must offer Retry");
  ok(
    block.includes("loadConfig()"),
    "Retry must re-run the same loadConfig, not fake a reload",
  );
});

test("Save stays disabled while the load has failed", () => {
  const at = source.indexOf('disabled={loading || configLoadState !== "LOADED"}');
  ok(
    at !== -1,
    "the Save button must be disabled unless a load has succeeded " +
      "(PO-SILENT-1 S4: no overwriting the real config with defaults)",
  );
  const button = source.slice(
    source.lastIndexOf("<Button", at),
    source.indexOf("Save Configuration", at),
  );
  ok(
    button.includes('type="submit"'),
    "the guarded button must be the Save Configuration submit button",
  );
});
