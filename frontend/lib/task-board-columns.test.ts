import { equal } from "node:assert/strict";
import { test } from "node:test";
import { TASK_BOARD_COLUMNS } from "./task-board-columns.ts";

test("Backlog is its own column, sorted before Pending", () => {
  equal(TASK_BOARD_COLUMNS[0].id, "BACKLOG");
  equal(TASK_BOARD_COLUMNS[0].title, "Backlog");
  equal(TASK_BOARD_COLUMNS[1].id, "PENDING");
  equal(TASK_BOARD_COLUMNS[1].title, "Pending");
});

test("existing board columns stay in order after Backlog", () => {
  equal(
    TASK_BOARD_COLUMNS.slice(1)
      .map((column) => `${column.id}:${column.title}`)
      .join("|"),
    "PENDING:Pending|IN_PROGRESS:In Progress|WAITING_FOR_CLIENT:Waiting for Client|COMPLETED:Completed",
  );
});
