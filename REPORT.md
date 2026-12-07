# PO-F215-1 send-back r2: tab before a secret name (NEW-1b)

Branch agent/corporal-qwen/70b8e6f1 (PR #235, send-back r2). Base cb8a9d18
(r1 head, which holds NEW-1..NEW-4). One new commit: 43b74b8
"PO-F215-1 NEW-1b: a tab before a secret name is still stripped"
(54 chars). Files: backend/src/common/logging/redact-error.ts, redact-error.spec.ts.

Finding (codex-luna 3719, high, new fail-open): QUERY_PARAM excluded TAB
from the query-name class (redact-error.ts:50 r1), so "x? \tcode=X" and
"x?\tcode=X" left code=X in the output (the parent branch stripped it).
Caused by my r1 brief wording ("keep all whitespace except a literal space
out of the name class"); the r2 corrected rule: ONLY CR and LF are
boundaries a name may not cross; a tab, like a space, may sit between the
'?'/'&' and the name.

Fix: QUERY_PARAM name class now admits a literal tab (drops \t; keeps the
\n\v\f\r exclusions), so the scanner reaches the name; the exact-word
check still splits the name on any non-name character, so "\tcode"
resolves to the word "code" and its value is stripped. Comments updated.

Tests (spec, same commit): it.each "PO-F215-1 NEW-1b strips a tab-
separated exact-word secret" over 'x? \tcode=SECRETVAL',
'x?\tcode=SECRETVAL', 'retry?\tsig=SECRETVAL&y=1' (SECRETVAL absent);
plus "PO-F215-1 NEW-1b keeps safe names and prose that contain a tab"
(x?\tcountry_code=US&barcode=123 unchanged; tabbed prose sentence
unchanged). CR/LF keep test, all r1 keep cases (country_code, barcode,
postcode, encoder, invitee, the r1 prose sentence) and the 640 KB
one-pass test (<500 ms) are unchanged and pass.

Verification (host, node 22.23.3, npm ci, backend/):
- FAIL-on-cb8a9d18 proof: fix stashed (spec only, on cb8a9d18) ->
  npm test -- --runInBand --testNamePattern 'NEW-1b' src/common/logging:
  3 failed, 114 skipped, 1 passed (all three strip cases leak SECRETVAL,
  e.g. "retry?\tsig=SECRETVAL&y=1" received verbatim).
- With fix: npm test -- --runInBand src/common/logging -> 118 passed,
  118 total (114 + 4 new), 3.1 s; 640 KB one-pass test passes <500 ms.
- npx eslint both touched files --max-warnings 0: OK.

Left / for Aaron: nothing; dispatcher pushes 43b74b8 to the same branch.
