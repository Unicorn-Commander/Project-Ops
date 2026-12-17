import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ASSISTANT_RETRY_MESSAGE,
  assistantChatFailureCopy,
} from "./assistant-panel-error.ts";

// PO-FIRST-SEEN-BATCH-1: the assistant panel must not show raw error text.
// API-level failures carry the fixed plain message from the /assistant/chat
// contract; network-level failures get one fixed retry sentence. The raw
// error stays in the console log only.

test("a plain API error message passes through", () => {
  const fixed = "The assistant could not be reached. Please try again in a moment.";
  equal(assistantChatFailureCopy(fixed), fixed);
});

test("anything that is not a plain string falls back to the retry sentence", () => {
  equal(assistantChatFailureCopy(undefined), ASSISTANT_RETRY_MESSAGE);
  equal(assistantChatFailureCopy(""), ASSISTANT_RETRY_MESSAGE);
  equal(assistantChatFailureCopy("   "), ASSISTANT_RETRY_MESSAGE);
  equal(assistantChatFailureCopy(42), ASSISTANT_RETRY_MESSAGE);
  equal(
    assistantChatFailureCopy({ message: "Network Error" }),
    ASSISTANT_RETRY_MESSAGE,
  );
});

test("the retry sentence is plain and retryable", () => {
  ok(ASSISTANT_RETRY_MESSAGE.toLowerCase().includes("try again"));
});

// The component must route both failure paths through the plain copy and
// keep raw detail in the log — source scan, like the other lib tests.
const component = readFileSync(
  fileURLToPath(
    new URL("../components/assistant-panel.tsx", import.meta.url),
  ),
  "utf8",
);

test("the API error path uses the mapper", () => {
  ok(
    component.includes("assistantChatFailureCopy(data.error)"),
    "an API-level failure must be mapped through assistantChatFailureCopy",
  );
  ok(
    !component.includes("throw new Error(data.error)"),
    "the API error must not be rethrown into the network catch",
  );
});

test("the network catch shows the fixed copy and logs log-safe", () => {
  const catchAt = component.indexOf("catch (err: unknown)");
  ok(catchAt !== -1, "expected the sendMessage network catch block");
  const catchBlock = component.slice(catchAt, component.indexOf("} finally {", catchAt));
  ok(
    catchBlock.includes("setError(ASSISTANT_RETRY_MESSAGE)"),
    "the network catch must show the fixed retry copy",
  );
  ok(
    catchBlock.includes("logSafeError(err)"),
    "the network catch must log the error through logSafeError",
  );
  ok(
    !catchBlock.includes("err as Error)?.message"),
    "the network catch must not surface err.message to the panel",
  );
});

test("the raw browser error fallback no longer exists", () => {
  ok(
    !component.includes("Something went wrong reaching the assistant."),
    "the old raw-error fallback text must be gone",
  );
});
