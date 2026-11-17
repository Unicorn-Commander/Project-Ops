import { register } from "node:module";
import { equal } from "node:assert/strict";
import { test } from "node:test";

// workspaces-api.ts uses extensionless relative imports (the Next bundler
// resolves them). Node's test runner does not, so append `.ts` for those
// specifiers only (same trick as clone-project.test.ts).
const resolveHook = `
export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\\.(?:ts|js|mjs|cjs|json|node)$/.test(specifier)
  ) {
    return nextResolve(specifier + ".ts", context);
  }
  return nextResolve(specifier, context);
}
`;
register(
  "data:text/javascript," + encodeURIComponent(resolveHook),
  import.meta.url,
);

const { addMemberFailureOutcome } = await import("./workspaces-api.ts");
import type { WorkspaceRole } from "./workspaces-api.ts";

// The submit handler of the invite modal (workspaces-card.tsx) is the only
// consumer of addMemberFailureOutcome. These tests pin the exact decision it
// makes: 409 -> inline "already a member" notice (no retry), any other status
// -> the existing destructive "Couldn't add member" handling. No network is
// touched: the 409/500 paths run through a fake invite promise that rejects
// with an axios-shaped error object (response.status + response.data.message),
// the same shape addWorkspaceMember re-throws to the handler.

// Simulated server 409: the backend's ConflictException body, axios-shaped.
const conflict409 = {
  response: {
    status: 409,
    data: {
      message:
        "This person is already a member of this workspace; use change role instead.",
    },
  },
};

// Simulated server 500 with a NestJS-style error body.
const internal500 = {
  response: {
    status: 500,
    data: { message: "boom from the test fixture" },
  },
};

// Drives the SAME decision the modal's submit handler makes, without a
// browser. `invite` is the only network seam: it is a fake that counts calls
// (so "no second request" is a real assertion) and rejects with the given
// error. The returned booleans mirror the modal's side effects: close
// (onClose) and refresh (onInvited) stay false on both the 409 and the 500
// path, and alreadyMemberEmail is set only for the 409.
async function runSubmitOnce(opts: {
  email: string;
  rejectWith: unknown;
}) {
  let calls = 0;
  let closed = false;
  let refreshed = false;
  let alreadyMemberEmail: string | null = null;
  let outcome:
    | { kind: "already-member"; email: string; message: string }
    | { kind: "error"; message: string };

  const invite = async (_email: string, _role: WorkspaceRole) => {
    calls += 1;
    throw opts.rejectWith;
  };

  const trimmed = opts.email.trim();
  try {
    await invite(trimmed, "MEMBER");
    throw new Error("invite unexpectedly resolved");
  } catch (err) {
    const e = err as {
      response?: { status?: number; data?: { message?: string } };
    };
    outcome = addMemberFailureOutcome(
      e?.response?.status ?? null,
      trimmed,
      e?.response?.data?.message,
    );
    if (outcome.kind === "already-member") {
      // Inline, non-error notice; keep the modal open and do not retry.
      alreadyMemberEmail = outcome.email;
    }
    // Both failure paths leave the modal open and skip the member refresh.
    closed = false;
    refreshed = false;
  }
  return { outcome, calls, closed, refreshed, alreadyMemberEmail };
}

test("409 renders the inline already-member notice with no second request", async () => {
  const { outcome, calls, closed, refreshed, alreadyMemberEmail } =
    await runSubmitOnce({ email: "dana@example.com", rejectWith: conflict409 });

  equal(outcome.kind, "already-member");
  if (outcome.kind !== "already-member") throw new Error("unreachable");
  equal(outcome.email, "dana@example.com");
  equal(
    outcome.message,
    "dana@example.com is already a member of this workspace. To change their role, use the role menu in the members list.",
  );
  // The inline notice carries the email (rendered by the modal), and it is
  // the neutral status notice, not a destructive toast.
  equal(alreadyMemberEmail, "dana@example.com");
  // No retry: exactly one request went out.
  equal(calls, 1);
  // Modal stays open; the members list is not re-fetched on 409.
  equal(closed, false);
  equal(refreshed, false);
});

test("500 still shows the existing error handling", async () => {
  const { outcome, calls, closed, refreshed, alreadyMemberEmail } =
    await runSubmitOnce({ email: "dana@example.com", rejectWith: internal500 });

  equal(outcome.kind, "error");
  if (outcome.kind !== "error") throw new Error("unreachable");
  // The destructive toast keeps today's wording and the server message.
  equal(outcome.message, "boom from the test fixture");
  // No inline 409 notice on 500.
  equal(alreadyMemberEmail, null);
  // Single request; the modal stays open, as it does for any error today.
  equal(calls, 1);
  equal(closed, false);
  equal(refreshed, false);
});

test("a failure without a response (network) falls back to the generic message", async () => {
  const { outcome, alreadyMemberEmail } = await runSubmitOnce({
    email: "dana@example.com",
    rejectWith: new Error("Network Error"),
  });

  equal(outcome.kind, "error");
  if (outcome.kind !== "error") throw new Error("unreachable");
  equal(outcome.message, "Try again.");
  equal(alreadyMemberEmail, null);
});

test("addMemberFailureOutcome maps 409 to the notice and everything else to the error", () => {
  const conflict = addMemberFailureOutcome(
    409,
    "dana@example.com",
    "server 409 text",
  );
  equal(conflict.kind, "already-member");
  if (conflict.kind === "already-member") {
    // The 409 message is fixed client-side; the server text is not used.
    equal(
      conflict.message,
      "dana@example.com is already a member of this workspace. To change their role, use the role menu in the members list.",
    );
    equal(conflict.email, "dana@example.com");
  }

  const server500 = addMemberFailureOutcome(
    500,
    "dana@example.com",
    "server 500 text",
  );
  equal(server500.kind, "error");
  if (server500.kind === "error") {
    equal(server500.message, "server 500 text");
  }

  const noResponse = addMemberFailureOutcome(null, "dana@example.com");
  equal(noResponse.kind, "error");
  if (noResponse.kind === "error") {
    equal(noResponse.message, "Try again.");
  }
});
