// Shared fixture builders for the PO-ROLE-UI-1 behavior tests.
import type { User } from "@/types";
import { useAuthStore } from "@/lib/store";

export function userWithRole(role: User["role"]): User {
  return {
    id: "u-role-ui-1",
    email: "person@example.com",
    username: "person",
    firstName: "Ada",
    lastName: "Lovelace",
    role,
    approved: true,
    createdAt: "2026-01-05T09:00:00.000Z",
  };
}

export function signIn(role: User["role"]) {
  useAuthStore.getState().setUser(userWithRole(role));
}

export function signOut() {
  useAuthStore.getState().setUser(null);
}

/** An axios-style failure with the { statusCode: 403, message: "Forbidden" }
 *  body the backend's http-exception.filter.ts sends on a role refusal. */
export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), {
    response: { status, data: { message } },
  });
}
