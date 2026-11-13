# Deep links sign you in once

A link to a Project-Ops screen works even when you are not signed in yet. For
example, the My tasks tile on Unicorn Commander Home points at
`/dashboard/my-tasks`. Open it while signed out and you still land on My tasks,
not on a sign-in screen you have to click through.

## What happens

1. The app sends you to `/auth/login?next=/dashboard/my-tasks`. The screen you
   asked for rides along as the `next` parameter.
2. The login page starts Unicorn Commander sign-in automatically, once. There
   is no extra button to press. This is the same SSO flow the "Sign in with SSO"
   button uses.
3. After sign-in you land on the screen you asked for.

Code: the login page runs this decision on load in
`frontend/app/auth/login/page.tsx` (the mount `useEffect`, lines 52-69). The
automatic start and the post-sign-in landing are decided by
`resolveLoginAutoSso` and `postSignInTarget` in
`frontend/lib/login-redirect.ts` (lines 41 and 68).

## If sign-in fails

You see the error and a "Sign in with SSO" button, and you can use email and
password instead. The page does not start sign-in again on its own.

Code: an SSO error bounce back is shown, not retried, in `resolveLoginAutoSso`
(`frontend/lib/login-redirect.ts`, lines 47-50). The error box and the button
are in `frontend/app/auth/login/page.tsx` (lines 158-187).

## It will not loop

There is one automatic sign-in attempt per 2 minutes. A second visit inside
that window just shows the login page. After 2 minutes a fresh automatic attempt
is allowed.

Code: the window is `SSO_ATTEMPT_WINDOW_MS = 2 * 60 * 1000` in
`frontend/lib/landing-redirect.ts` (line 48). The check that blocks a repeat
attempt inside the window is `isSsoAttemptBlocked`, used by
`resolveLoginAutoSso` (`frontend/lib/login-redirect.ts`, lines 55-57).

## Only same-site paths are accepted

The `next` target must be a same-site path that starts with a single `/`, such
as `/dashboard/my-tasks`. Off-site or malformed targets (for example
`//evil.com`) are rejected, so a deep link can never send you to another site.

Code: `isSafeReturnPath` in `frontend/lib/landing-redirect.ts` (lines 26-35)
defines what counts as safe. It gates the `next` parameter in
`resolveLoginAutoSso` (`frontend/lib/login-redirect.ts`, lines 52-54) and the
post-sign-in target in `postSignInTarget` (lines 68-74).
