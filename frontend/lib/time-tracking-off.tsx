import * as React from "react";
import { TimerOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";

/**
 * R3 (PO-ROUTES-1): TIME_TRACKING_ENABLED defaults ON; when an operator turns
 * it OFF the backend time-tracking routes answer 404 (the guard throws a
 * NotFoundException). A 404 from those routes means "the feature is off for
 * this deployment", not a network failure, so the time-tracking pages render
 * a plain off state instead of their error surfaces. Default-ON behaviour is
 * untouched: a 404 from any other route is not matched here.
 */

/** True when the error is a 404 from the API (the switch-off answer). */
export function isTimeTrackingOffError(error: unknown): boolean {
  return (error as { response?: { status?: number } } | null)
    ?.response?.status === 404;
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
