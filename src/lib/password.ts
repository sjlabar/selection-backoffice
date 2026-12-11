import { hash, verify } from "@node-rs/argon2";

// OWASP interactive login profile: argon2id, 19 MiB, 2 passes, 1 lane.
// algorithm omitted: @node-rs/argon2 defaults to argon2id. The const enum cannot
// be referenced while isolatedModules is on.
const OPTIONS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const MIN_PASSWORD_LENGTH = 10;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

export function verifyPassword(hashed: string, password: string): Promise<boolean> {
  return verify(hashed, password);
}

export function passwordProblem(password: string, username: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > 200) return "That password is too long.";
  if (username && password.toLowerCase() === username.toLowerCase()) {
    return "The password cannot be the username.";
  }
  return null;
}

let dummy: Promise<string> | null = null;

export function dummyPasswordHash(): Promise<string> {
  dummy ??= hashPassword("not-a-real-selection-password");
  return dummy;
}
