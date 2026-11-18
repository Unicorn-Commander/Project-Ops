# Release step: retire pre-link sessions, then review PATs by hand (operator doc)

One-time step for the release that adds `users.tokenVersion` (migration
`20261117180000_user_token_version_local_login`). Rows that were SSO-linked
before this release never passed through the new link path, which bumps the
session generation at link time, so a locally signed JWT minted before the
link (no `ver` claim, read as generation 0) would still open the account.
Kit runs this per ring, right after the migration. All placeholders below
are fictional.

## 1. Run the script

```bash
cd backend
# dry run (default): prints how many SSO-linked rows would be bumped
npx ts-node scripts/retire-pre-link-credentials.ts
# write: one UPDATE that bumps tokenVersion on every row with a keycloakId
npx ts-node scripts/retire-pre-link-credentials.ts --apply
```

It reads `DATABASE_URL` (the BYPASSRLS admin URL) and prints counts only:
never an id, email, name or path. The only effect is one forced re-login of
pre-release local sessions on linked rows; SSO users sign in again through
SSO. It changes no password and revokes no personal access token (it re-stamps linked users' PATs to the
new `tokenVersion`, which PATs now honour), and there
is nothing to undo.

## 2. Review the PATs of SSO-linked users by hand

A personal access token minted on a row before the real person claimed it
through SSO is not retired by the script (an agent or integration token on
the same row must keep working). The operator lists them and decides.
Read-only; user ids and dates only, no names or emails:

```sql
SELECT p."userId", p.id AS pat_id, p."createdAt", p."expiresAt", p."workspaceId"
FROM personal_access_tokens p
JOIN users u ON u.id = p."userId"
WHERE u."keycloakId" IS NOT NULL
  AND p."revokedAt" IS NULL
ORDER BY p."userId", p."createdAt";
```

Revoke any token that is not a known agent or operator token (the API's
`DELETE /auth/pats/:id` is owner-only, so the operator revokes by id):

```sql
UPDATE personal_access_tokens SET "revokedAt" = now()
WHERE id = '<pat_id>' AND "revokedAt" IS NULL;
```

Re-run the SELECT afterwards; it should list only the tokens you decided to
keep.
