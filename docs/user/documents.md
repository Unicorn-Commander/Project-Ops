<!--
  Reader: a Project-Ops client-portal user on the Documents screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Documents

Documents is where the files shared with you live. Everything your team has
sent you, such as proposals, deliverables, and reports, is collected here and
grouped by project so you can browse in context.
<!-- frontend/app/client-portal/documents/page.tsx:142 -->

You reach it from the "Documents" item in the client portal sidebar.
<!-- frontend/app/client-portal/layout.tsx:58 -->
That item links to `/client-portal/documents`. A link to that screen still
works when you are signed out. See [Deep links sign you in once](deep-links.md).

## What you see

At the top are two summary cards:

- Shared documents: how many files you have.
  <!-- frontend/app/client-portal/documents/page.tsx:151 -->
- Across projects: how many projects those files span.
  <!-- frontend/app/client-portal/documents/page.tsx:158 -->

Below them, your files are grouped under one card per project. Each project
header shows the project title, its number (for example `#142`), and a badge
counting the files in that project.
<!-- frontend/app/client-portal/documents/page.tsx:210 -->
<!-- frontend/app/client-portal/documents/page.tsx:213 -->
<!-- frontend/app/client-portal/documents/page.tsx:217-220 -->

Inside each project, every file is a row. A row shows the file name, its
description when there is one, the file size, the date it was uploaded, and who
uploaded it.
<!-- frontend/app/client-portal/documents/page.tsx:235 -->
<!-- frontend/app/client-portal/documents/page.tsx:239 -->
<!-- frontend/app/client-portal/documents/page.tsx:243 -->
<!-- frontend/app/client-portal/documents/page.tsx:248 -->
<!-- frontend/app/client-portal/documents/page.tsx:253 -->

A small colored icon on the left of each row hints at the file type (image,
PDF, document, or spreadsheet).
<!-- frontend/app/client-portal/documents/page.tsx:54-77 -->

A colored badge on the right shows the returned file status. The client portal
service filters this list to documents with status `UPLOADED`.
<!-- backend/src/client-portal/client-portal.service.ts:328-350 -->
<!-- frontend/app/client-portal/documents/page.tsx:258-265 -->

## Main actions

Search narrows the list. Type in the search box and the list keeps only the
files whose name, description, project number, or project title match what you
typed.
<!-- frontend/app/client-portal/documents/page.tsx:171 -->
<!-- frontend/app/client-portal/documents/page.tsx:106-114 -->

Open a project to view its document listing. Click a project header to go to
that project's page, where the Documents section lists the files in context.
<!-- frontend/app/client-portal/documents/page.tsx:202 -->
<!-- frontend/app/client-portal/projects/[id]/page.tsx:350-389 -->

## When it is empty

If nothing has been shared with you yet, you see "No documents yet" with a note
that files will appear here as they are shared.
<!-- frontend/app/client-portal/documents/page.tsx:192-193 -->

If a search matches nothing, you see "No matching documents" instead, and can
try a different word.
<!-- frontend/app/client-portal/documents/page.tsx:186-187 -->

## Tip

Search also matches the project, not just the file. Type a project name or
number to see only that project's files, then click its header to open the
project. For the work side of a project, see [My tasks](my-tasks.md).
