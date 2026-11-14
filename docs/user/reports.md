<!--
  Reader: a Project-Ops user on the Reports screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Reports

Reports is where you check how the business is doing: portfolio health,
profitability, and delivery throughput across your workspace.
<!-- frontend/app/dashboard/reports/page.tsx:59-62 -->

The page holds three views behind a segmented tab control: **Portfolio**,
**Profitability**, and **Throughput**.
<!-- frontend/app/dashboard/reports/page.tsx:31-35 -->
Each view is a set of chart-plus-table sections, and only the tab you are
looking at loads its data, so switching tabs is quick.
<!-- frontend/app/dashboard/reports/page.tsx:72-74 -->

## Portfolio

Four counters up top: **Active projects**, **Logged vs budget**,
**Billed vs budget**, and **Tasks completed**.
<!-- frontend/components/reporting/portfolio-section.tsx:205 -->
<!-- frontend/components/reporting/portfolio-section.tsx:212 -->
<!-- frontend/components/reporting/portfolio-section.tsx:219 -->
<!-- frontend/components/reporting/portfolio-section.tsx:226 -->

Below them is a **Projects by status** donut chart
<!-- frontend/components/reporting/portfolio-section.tsx:238 -->
and a per-project table with columns **Project**, **Client**, **Status**,
**Hours (logged/budget)**, **Billed**, and **Complete**.
<!-- frontend/components/reporting/portfolio-section.tsx:328 -->
<!-- frontend/components/reporting/portfolio-section.tsx:337 -->
<!-- frontend/components/reporting/portfolio-section.tsx:345 -->
<!-- frontend/components/reporting/portfolio-section.tsx:353 -->
<!-- frontend/components/reporting/portfolio-section.tsx:361 -->
<!-- frontend/components/reporting/portfolio-section.tsx:369 -->
Click a column header to sort the table.
<!-- frontend/components/reporting/portfolio-section.tsx:323 -->

## Profitability

This tab shows **Billable value**, **Billed**, **Margin**, and **Margin %**
counters plus a **Margin by project** chart.
<!-- frontend/components/reporting/profitability-section.tsx:164 -->
<!-- frontend/components/reporting/profitability-section.tsx:171 -->
<!-- frontend/components/reporting/profitability-section.tsx:178 -->
<!-- frontend/components/reporting/profitability-section.tsx:185 -->
<!-- frontend/components/reporting/profitability-section.tsx:197 -->
It is limited to managers and admins. Everyone else sees a "No financial
visibility" notice instead of the numbers.
<!-- frontend/components/reporting/profitability-section.tsx:155-156 -->

## Throughput

This tab answers "how much work are we finishing?" with **Tasks completed**
and **Projects completed** counters and a **Tasks completed over time**
chart.
<!-- frontend/components/reporting/throughput-section.tsx:158 -->
<!-- frontend/components/reporting/throughput-section.tsx:165 -->
<!-- frontend/components/reporting/throughput-section.tsx:177 -->
A date-range control lets you pick **This month**, **Last 30 days**, **This
quarter**, **Year to date**, **Last 12 months**, or **All time**; it starts on
Last 12 months.
<!-- frontend/components/reporting/shared.tsx:325-331 -->
<!-- frontend/components/reporting/throughput-section.tsx:64 -->

## When the charts are empty

Fresh workspaces see "No projects yet" on the Portfolio tab
<!-- frontend/components/reporting/portfolio-section.tsx:386-390 -->
and "No completed tasks yet" on Throughput
<!-- frontend/components/reporting/throughput-section.tsx:252-253 -->
until there is logged and completed work to plot. If a report fails to load,
use the **Try again** button on the error card.
<!-- frontend/components/reporting/portfolio-section.tsx:188-189 -->

## Tip

Reports only reflect work that is recorded, so if a chart looks wrong, check
that your team is logging time and closing tasks first. See
[My tasks](my-tasks.md) for the daily side of that, and
[Deep links](deep-links.md) to bookmark a screen and open it straight from
your own link.
