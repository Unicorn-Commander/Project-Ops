// PO-FIRST-SEEN-BATCH-1: the assistant panel must not show raw error text.
// The /api/assistant/chat contract returns a fixed, plain message in `error`
// when a turn fails (ASSISTANT_CHAT_FAILED in assistant.controller.ts) and
// the raw error only reaches the server log. Network-level failures never
// reach the API at all and must not surface the browser's raw exception text
// (e.g. "Network Error", "Request failed with status code 502"). Both cases
// map to plain retryable copy here; the raw detail stays in the console log
// (log-safe) when a network failure happens.

export const ASSISTANT_RETRY_MESSAGE =
  "Something went wrong with the assistant. Please try again.";

/**
 * The panel copy for a failed assistant turn.
 *
 * `responseError` is the `error` field of a chat response. The contract
 * guarantees a fixed plain string; pass it through when it is one. Anything
 * else (absent, empty, or a parse quirk) falls back to the fixed retry
 * sentence — the same copy a network failure gets.
 *
 * Pure and synchronous so the node test runner can exercise the decision
 * without a browser.
 */
export function assistantChatFailureCopy(responseError?: unknown): string {
  if (typeof responseError === "string" && responseError.trim() !== "") {
    return responseError;
  }
  return ASSISTANT_RETRY_MESSAGE;
}
