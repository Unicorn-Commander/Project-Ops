import { deepEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  buildCreateUserRequest,
  buildUpdateUserRequests,
  isInstanceOperator,
  type CreateUserForm,
  type EditableUserFields,
} from "./user-admin-requests.ts";

// The create / edit user modals build their requests through these helpers,
// so these tests pin the exact body each caller type sends. No network: the
// helpers return { method, path, body } and the modal hands that to axios.

const createForm: CreateUserForm = {
  firstName: "Dana",
  lastName: "Example",
  email: "dana@example.com",
  username: "dana",
  password: "correct-horse-battery",
  role: "ADMIN",
  isActive: false,
};

test("isInstanceOperator is true only for a switcher entry flagged by the backend", () => {
  equal(isInstanceOperator({ isOperator: true }), true);
  equal(isInstanceOperator({ isOperator: false }), false);
  // Cached list from an older build (no flag), or no active workspace yet.
  equal(isInstanceOperator({}), false);
  equal(isInstanceOperator(null), false);
  equal(isInstanceOperator(undefined), false);
});

test("workspace caller: create posts to /users with CreateUserDto fields only", () => {
  const req = buildCreateUserRequest(createForm, false);
  equal(req.method, "post");
  equal(req.path, "/users");
  // The strict DTO rejects these with a 400, and the server forces STAFF.
  ok(!("role" in req.body), "role must not be sent");
  ok(!("isActive" in req.body), "isActive must not be sent");
  ok(!("keycloakId" in req.body), "keycloakId must not be sent");
  // A password planted from a customer workspace would survive a later SSO
  // link of the row (account pre-squatting); only the operator sets one.
  ok(!("password" in req.body), "password must not be sent");
  deepEqual(req.body, {
    firstName: "Dana",
    lastName: "Example",
    email: "dana@example.com",
    username: "dana",
  });
});

test("operator: create goes to /operator/users carrying password, role and isActive", () => {
  const req = buildCreateUserRequest(createForm, true);
  equal(req.method, "post");
  equal(req.path, "/operator/users");
  deepEqual(req.body, {
    firstName: "Dana",
    lastName: "Example",
    email: "dana@example.com",
    username: "dana",
    password: "correct-horse-battery",
    role: "ADMIN",
    isActive: false,
  });
  ok(!("keycloakId" in req.body), "the modal never pre-links an SSO identity");
});

const current: EditableUserFields = {
  firstName: "Dana",
  lastName: "Example",
  email: "dana@example.com",
  username: "dana",
  role: "STAFF",
  isActive: true,
};

test("workspace caller: edit sends display fields only, never the global fields", () => {
  const form: EditableUserFields = {
    ...current,
    firstName: "Dani",
    email: "attacker@example.com",
    role: "ADMIN",
    isActive: false,
  };
  const reqs = buildUpdateUserRequests("u1", current, form, false);
  deepEqual(reqs, [
    { method: "patch", path: "/users/u1", body: { firstName: "Dani", lastName: "Example" } },
  ]);
});

test("operator: edit adds one /operator/users PATCH with only the changed global fields", () => {
  const form: EditableUserFields = { ...current, role: "MANAGER", isActive: false };
  const reqs = buildUpdateUserRequests("u1", current, form, true);
  equal(reqs.length, 2);
  deepEqual(reqs[0], {
    method: "patch",
    path: "/users/u1",
    body: { firstName: "Dana", lastName: "Example" },
  });
  deepEqual(reqs[1], {
    method: "patch",
    path: "/operator/users/u1",
    body: { role: "MANAGER", isActive: false },
  });
});

test("operator: no global change means no /operator/users request", () => {
  const reqs = buildUpdateUserRequests("u1", current, { ...current, lastName: "Sample" }, true);
  equal(reqs.length, 1);
  equal(reqs[0].path, "/users/u1");
});
