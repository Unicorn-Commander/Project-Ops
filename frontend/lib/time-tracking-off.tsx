import * as React from "react";
import { TimerOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";

/**
 * R3 (PO-ROUTES-1), R2-2 (send-back): TIME_TRACKING_ENABLED defaults ON; when
 * an operator turns it OFF the guard
 * (backend/src/common/workspace/time-tracking-enabled.guard.ts) throws
 * NotFoundException('Time tracking is not enabled'). But other 404s on these
 * pages are real failures: POST /billing/drafts can 404 "Client contact with
 * ID ... not found" and invoice sync can 404 "Accounting-Ops has no such
 * invoice". So the off state must match the guard's exact message, not any
 * 404; every other 404 keeps the page's error surface. Default-ON behaviour
 * is untouched.
 */

/** The exact 404 body message the switch-off guard throws. */
export const TIME_TRACKING_OFF_404_MESSAGE = "Time tracking is not enabled";

/** True when the error is the switch-off guard's 404, not any other 404. */
export function isTimeTrackingOffError(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } } | null)
    ?.response;
  if (response?.status !== 404) {
    return false;
  }
  return response.data?.message === TIME_TRACKING_OFF_404_MESSAGE;
}

/** The one plain sentence every time-tracking page shows while it is off. */
export const TIME_TRACKING_OFF_MESSAGE =
  "Time tracking is turned off for this workspace";

/** Full-page off state for the time-tracking pages (billing / time / reports). */
export function TimeTrackingOffState({
  retry,
}: {
  retry?: React.ReactNode;
}) {
  return (
    <Card className="p-6">
      <EmptyState
        icon={TimerOff}
        iconTone="zinc"
        title="Time tracking is turned off"
        body={TIME_TRACKING_OFF_MESSAGE}
        action={retry}
      />
    </Card>
  );
}
