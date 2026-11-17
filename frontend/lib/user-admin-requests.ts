/**
 * Request shapes for the admin "Add user" / "Edit user" modals.
 *
 * The `users` row is GLOBAL (one row shared by every workspace the person
 * belongs to), so the backend splits user writes in two:
 *
 *  - `POST /users` and `PATCH /users/:id` (workspace scope): a workspace admin
 *    may create a STAFF member (email and names only, no password: the
 *    person signs in through SSO) or change display fields (firstName,
 *    lastName). The DTOs are strict allow-lists and the ValidationPipe
 *    forbids unknown keys, so a body carrying `role`, `isActive`,
 *    `keycloakId` or `password` is a 400 for everyone, operators included.
 *  - `POST /operator/users` and `PATCH /operator/users/:id` (InstanceOperatorGuard):
 *    only a caller acting INSIDE the operator workspace may choose the global
 *    role, the active flag, a local password, or rewrite email / username.
 *
 * These helpers pick the route and build exactly the body that route accepts,
 * so a modal never posts a field the caller is not allowed to set. They are
 * pure (no network, no React) so lib/user-admin-requests.test.ts can pin the
 * payload for each caller type.
 */
import type { WorkspaceMembership } from "./workspace";

/** The create form as the modal holds it (role / isActive always present). */
export interface CreateUserForm {
  firstName: string;
  lastName: string;
  email: string;
  username: string;
  password: string;
  role: string;
  isActive: boolean;
}

/** The identity + global fields the edit modal starts from and edits. */
export interface EditableUserFields {
  firstName: string;
  lastName: string;
  email: string;
  username: string;
  role: string;
  isActive: boolean;
}

export interface UserWriteRequest {
  method: "post" | "patch";
  path: string;
  body: Record<string, string | boolean>;
}

/**
 * Whether the ACTIVE workspace is the instance-operator workspace. This is the
 * same test InstanceOperatorGuard makes server-side (caller workspace ===
 * DEFAULT_WORKSPACE_ID); the backend reports it on each switcher entry as
 * `isOperator`. A missing or null workspace is never the operator.
 */
export function isInstanceOperator(
  activeWorkspace: Pick<WorkspaceMembership, "isOperator"> | null | undefined,
): boolean {
  return activeWorkspace?.isOperator === true;
}

/**
 * Build the create request. Workspace caller: `POST /users` with the
 * CreateUserDto fields only (the server creates a STAFF member without a
 * password; `password`, `role` and `isActive` are dropped here, never sent).
 * Operator: `POST /operator/users` with the password, role and isActive as
 * chosen.
 */
export function buildCreateUserRequest(
  form: CreateUserForm,
  operator: boolean,
): UserWriteRequest {
  const base = {
    firstName: form.firstName,
    lastName: form.lastName,
    email: form.email,
    username: form.username,
  };
  if (!operator) {
    return { method: "post", path: "/users", body: base };
  }
  return {
    method: "post",
    path: "/operator/users",
    body: { ...base, password: form.password, role: form.role, isActive: form.isActive },
  };
}

/**
 * Build the update requests, in order. Always a display-field PATCH on the
 * workspace route. For an operator, a second PATCH on the operator route
 * carrying only the global fields that actually changed (none changed: no
 * second request). For a workspace caller the global fields are never sent,
 * whatever the form holds, because that route would answer 403 and the
 * display edit would already have been applied.
 */
export function buildUpdateUserRequests(
  userId: string,
  current: EditableUserFields,
  form: EditableUserFields,
  operator: boolean,
): UserWriteRequest[] {
  const requests: UserWriteRequest[] = [
    {
      method: "patch",
      path: `/users/${userId}`,
      body: { firstName: form.firstName, lastName: form.lastName },
    },
  ];
  if (!operator) return requests;

  const globalPatch: Record<string, string | boolean> = {};
  if (form.email !== current.email) globalPatch.email = form.email;
  if (form.username !== current.username) globalPatch.username = form.username;
  if (form.role !== current.role) globalPatch.role = form.role;
  if (form.isActive !== current.isActive) globalPatch.isActive = form.isActive;
  if (Object.keys(globalPatch).length > 0) {
    requests.push({ method: "patch", path: `/operator/users/${userId}`, body: globalPatch });
  }
  return requests;
}
