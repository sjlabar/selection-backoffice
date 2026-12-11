import { AsyncLocalStorage } from "node:async_hooks";
import { hasPermission, type Permission } from "@/lib/permissions";

export class AuthError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

type ActorState = {
  id: string;
  roles: readonly string[];
};

const current = new AsyncLocalStorage<ActorState>();

export function enterActor(actor: ActorState): void {
  current.enterWith(actor);
}

export function actingUserId(permission: Permission): string {
  const actor = current.getStore();
  if (!actor) throw new AuthError(401, "Sign in is required.");
  if (!hasPermission(actor.roles, permission)) throw new AuthError(403, "You cannot do that.");
  return actor.id;
}
