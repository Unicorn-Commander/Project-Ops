import { after, test } from "node:test";
import { ok } from "node:assert/strict";
import type { ComponentType } from "react";
import { enableRenderStubs, bodyText,
  byText,
  clearKitTimers,
  click,
  flush,
  installDom,
  render,
  resetDomState,
  type RenderHandle,
} from "./test-kit/render.ts";

// PO-ROLE-UI-1 R7 as BEHAVIOR (P3-b send-back): the staff welcome tour runs
// for STAFF too, so its slides must promise only what STAFF can do. Render
// the real <StaffOnboarding> (fresh guidance storage -> the tour auto-starts)
// and walk the three rendered slides.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type Module = { StaffOnboarding: ComponentType };
let handle: RenderHandle | null = null;

after(async () => {
  if (handle) await handle.unmount();
  clearKitTimers();
});

async function openTour() {
  resetDomState();
  const { StaffOnboarding } = (await import(
    "@/components/onboarding/staff-onboarding"
  )) as Module;
  handle = await render(<StaffOnboarding />);
  for (let i = 0; i < 5 && !bodyText().includes("Welcome to Project Ops"); i += 1) {
    await flush();
  }
  ok(bodyText().includes("Welcome to Project Ops"), "the tour auto-started");
}

test("slide 1 promises only what STAFF can do (no billing claim), in existing app words", async () => {
  await openTour();
  const body = bodyText();
  ok(
    body.includes("Your workspace for planning work and tracking time."),
    "the reworded slide renders",
  );
  ok(
    body.includes("Projects, tasks, the schedule, and your CRM all live in one place"),
    "reuses wording the app already ships",
  );
  const dialog = document.querySelector('[role="dialog"]');
  ok(dialog, "the tour slide is a rendered dialog");
  const slide = dialog?.textContent ?? "";
  ok(slide.includes("Welcome to Project Ops"), "slide 1 is on screen");
  ok(!slide.toLowerCase().includes("bill"), "no billing promise to STAFF");
});

test("slides 2 and 3 still render unchanged", async () => {
  await openTour();
  const next = () => byText(document.body, "Next");
  await click(next(), "Next to slide 2");
  ok(
    bodyText().includes(
      "See your projects as a list, drag tasks across the Kanban board",
    ),
    "slide 2 renders",
  );
  await click(next(), "Next to slide 3");
  ok(
    bodyText().includes(
      "Press \u2318K (Ctrl K on Windows / Linux) anywhere",
    ),
    "slide 3 renders",
  );
});
