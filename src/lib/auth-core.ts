import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { LOGIN_LOCK_AFTER, LOGIN_LOCK_MINUTES, SESSION_TTL_HOURS } from "@/lib/auth-constants";
import { dummyPasswordHash, hashPassword, passwordProblem, verifyPassword } from "@/lib/password";
import { isRoleCode, type RoleCode } from "@/lib/permissions";
import { normalizePkPhone } from "@/lib/phone";

export type Db = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
};

export type LoginResult =
  | { ok: true; userId: string; mustChangePassword: boolean }
  | { ok: false; error: "invalid" | "locked" };

export type IssuedSession = {
  token: string;
  csrfToken: string;
  expiresAt: Date;
};

export type LoadedSession = {
  id: string;
  username: string;
  displayName: string;
  roles: string[];
  mustChangePassword: boolean;
  csrfToken: string;
  expiresAt: Date;
};

const USERNAME = /^[a-z][a-z0-9._-]{2,40}$/;

export function parseLoginIdentifier(
  raw: string,
): { key: string; username: string | null; phone: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  const phone = normalizePkPhone(trimmed);
  if (phone) return { key: phone, username: null, phone };
  const username = trimmed.toLowerCase();
  if (!USERNAME.test(username)) return null;
  return { key: username, username, phone: null };
}

export function usernameProblem(username: string): string | null {
  if (!USERNAME.test(username)) {
    return "Username is 3–41 characters: a letter, then letters, digits, dots, or hyphens.";
  }
  return null;
}

function sha256(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function csrfMatches(formValue: unknown, expected: string | undefined): boolean {
  if (typeof formValue !== "string" || !expected) return false;
  const left = Buffer.from(formValue);
  const right = Buffer.from(expected);
  if (left.length !== right.length || left.length < 20) return false;
  return timingSafeEqual(left, right);
}

async function recentFailures(db: Db, key: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    `
    SELECT count(*)::int AS n
    FROM login_attempts
    WHERE identifier = $1
      AND NOT succeeded
      AND attempted_at > now() - ($2::int * interval '1 minute')
      AND attempted_at >= coalesce(
        (SELECT max(attempted_at) FROM login_attempts WHERE identifier = $1 AND succeeded),
        '-infinity'::timestamptz
      )
    `,
    [key, LOGIN_LOCK_MINUTES],
  );
  return rows.rows[0]?.n ?? 0;
}

async function noteFailure(db: Db, userId: string | null, failures: number): Promise<void> {
  if (!userId) return;
  await db.query(
    `
    UPDATE users
    SET failed_login_count = failed_login_count + 1,
        locked_until = CASE
          WHEN $2::int >= $3::int THEN now() + ($4::int * interval '1 minute')
          ELSE locked_until
        END
    WHERE id = $1::bigint
    `,
    [userId, failures, LOGIN_LOCK_AFTER, LOGIN_LOCK_MINUTES],
  );
}

export async function authenticate(db: Db, rawIdentifier: string, password: string): Promise<LoginResult> {
  const parsed = parseLoginIdentifier(rawIdentifier);
  const key = parsed?.key ?? rawIdentifier.trim().toLowerCase().slice(0, 80);
  if (!key) return { ok: false, error: "invalid" };

  const lockedRows = await db.query<{ locked: boolean }>(
    `
    SELECT EXISTS (
      SELECT 1 FROM users
      WHERE can_sign_in
        AND (
          ($1::text IS NOT NULL AND username = $1)
          OR ($2::text IS NOT NULL AND phone = $2)
        )
        AND locked_until IS NOT NULL
        AND locked_until > now()
    ) AS locked
    `,
    [parsed?.username ?? null, parsed?.phone ?? null],
  );
  if (lockedRows.rows[0]?.locked || (await recentFailures(db, key)) >= LOGIN_LOCK_AFTER) {
    return { ok: false, error: "locked" };
  }

  const found = parsed
    ? await db.query<{
        id: string;
        password_hash: string | null;
        is_active: boolean;
        can_sign_in: boolean;
        must_change_password: boolean;
      }>(
        `
        SELECT id::text AS id, password_hash, is_active, can_sign_in, must_change_password
        FROM users
        WHERE kind = 'person'
          AND (
            ($1::text IS NOT NULL AND username = $1)
            OR ($2::text IS NOT NULL AND phone = $2)
          )
        `,
        [parsed.username, parsed.phone],
      )
    : { rows: [] };

  const user = found.rows[0] ?? null;
  const hash = user?.password_hash ?? null;
  const passwordOk = hash ? await verifyPassword(hash, password) : (await verifyPassword(await dummyPasswordHash(), password)) && false;
  const usable = Boolean(user && user.is_active && user.can_sign_in && hash && passwordOk);

  if (!usable || !user) {
    await db.query(`INSERT INTO login_attempts (identifier, succeeded) VALUES ($1, false)`, [key]);
    const failures = await recentFailures(db, key);
    if (user) await noteFailure(db, user.id, failures);
    if (failures >= LOGIN_LOCK_AFTER) return { ok: false, error: "locked" };
    return { ok: false, error: "invalid" };
  }

  await db.query(`INSERT INTO login_attempts (identifier, succeeded) VALUES ($1, true)`, [key]);
  await db.query(
    `UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = $1::bigint`,
    [user.id],
  );
  return { ok: true, userId: user.id, mustChangePassword: user.must_change_password };
}

export async function issueSession(db: Db, userId: string): Promise<IssuedSession> {
  const token = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(32).toString("base64url");
  const rows = await db.query<{ expires_at: Date }>(
    `
    INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at)
    VALUES ($1::bigint, $2, $3, now() + ($4::int * interval '1 hour'))
    RETURNING expires_at
    `,
    [userId, sha256(token), csrfToken, SESSION_TTL_HOURS],
  );
  const expiresAt = rows.rows[0]?.expires_at;
  if (!expiresAt) throw new Error("The session was not saved.");
  return { token, csrfToken, expiresAt };
}

export async function sessionByToken(db: Db, token: string | undefined): Promise<LoadedSession | null> {
  if (!token || token.length < 20) return null;
  const rows = await db.query<{
    id: string;
    username: string;
    display_name: string;
    must_change_password: boolean;
    csrf_token: string;
    expires_at: Date;
    roles: string[] | null;
  }>(
    `
    SELECT u.id::text AS id,
           u.username,
           u.display_name,
           u.must_change_password,
           s.csrf_token,
           s.expires_at,
           array_remove(array_agg(r.code ORDER BY r.sort_order), NULL) AS roles
    FROM sessions AS s
    JOIN users AS u ON u.id = s.user_id
    LEFT JOIN user_roles AS ur ON ur.user_id = u.id
    LEFT JOIN roles AS r ON r.id = ur.role_id AND r.is_active
    WHERE s.token_hash = $1
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
      AND u.is_active
      AND u.can_sign_in
      AND u.kind = 'person'
    GROUP BY u.id, s.id
    `,
    [sha256(token)],
  );
  const row = rows.rows[0];
  if (!row) return null;
  await db.query(`UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [
    sha256(token),
  ]);
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    roles: row.roles ?? [],
    mustChangePassword: row.must_change_password,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
  };
}

export async function revokeToken(db: Db, token: string): Promise<void> {
  await db.query(
    `UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`,
    [sha256(token)],
  );
}

export async function revokeUserSessions(db: Db, userId: string, exceptToken?: string): Promise<void> {
  await db.query(
    `
    UPDATE sessions
    SET revoked_at = now()
    WHERE user_id = $1::bigint
      AND revoked_at IS NULL
      AND ($2::text IS NULL OR token_hash IS DISTINCT FROM $2)
    `,
    [userId, exceptToken ? sha256(exceptToken) : null],
  );
}

export async function changePassword(
  db: Db,
  userId: string,
  username: string,
  currentPassword: string,
  nextPassword: string,
  keepToken?: string,
): Promise<string | null> {
  const problem = passwordProblem(nextPassword, username);
  if (problem) return problem;
  if (nextPassword === currentPassword) return "Choose a different password.";
  const rows = await db.query<{ password_hash: string | null }>(
    `SELECT password_hash FROM users WHERE id = $1::bigint AND is_active AND can_sign_in`,
    [userId],
  );
  const hash = rows.rows[0]?.password_hash;
  if (!hash || !(await verifyPassword(hash, currentPassword))) return "The current password is wrong.";
  const nextHash = await hashPassword(nextPassword);
  await db.query(
    `
    UPDATE users
    SET password_hash = $2,
        must_change_password = false,
        password_changed_at = now(),
        failed_login_count = 0,
        locked_until = NULL
    WHERE id = $1::bigint
    `,
    [userId, nextHash],
  );
  await revokeUserSessions(db, userId, keepToken);
  return null;
}

function roleList(codes: readonly string[]): RoleCode[] {
  const unique: RoleCode[] = [];
  for (const code of codes) {
    if (!isRoleCode(code) || unique.includes(code)) continue;
    unique.push(code);
  }
  return unique;
}

async function roleId(db: Db, code: RoleCode): Promise<string> {
  const rows = await db.query<{ id: string }>(`SELECT id::text AS id FROM roles WHERE code = $1 AND is_active`, [
    code,
  ]);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error("That role is not in the database.");
  return id;
}

async function otherRealOwners(db: Db, userId: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    `
    SELECT count(DISTINCT u.id)::int AS n
    FROM users AS u
    JOIN user_roles AS ur ON ur.user_id = u.id
    JOIN roles AS r ON r.id = ur.role_id AND r.code = 'owner'
    WHERE u.id <> $1::bigint
      AND u.is_active
      AND u.can_sign_in
      AND u.password_hash IS NOT NULL
      AND coalesce(u.notes, '') NOT LIKE 'EXAMPLE:%'
      AND coalesce(u.email, '') NOT LIKE '%.placeholder@selection.pk'
    `,
    [userId],
  );
  return rows.rows[0]?.n ?? 0;
}

async function writeAudit(
  db: Db,
  actorId: string,
  rowId: string,
  action: "insert" | "update",
  reason: string,
  values: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `
    INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
    VALUES ('users', $1::bigint, $2, $3::jsonb, $4, $5::bigint)
    `,
    [rowId, action, JSON.stringify(values), reason, actorId],
  );
}

export async function createStaffUser(
  db: Db,
  input: {
    actorId: string;
    displayName: string;
    username: string;
    phone: string | null;
    roleCodes: readonly string[];
    temporaryPassword: string;
  },
): Promise<string> {
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error("A name is required.");
  const username = input.username.trim().toLowerCase();
  const nameError = usernameProblem(username);
  if (nameError) throw new Error(nameError);
  const phone = input.phone ? normalizePkPhone(input.phone) : null;
  if (input.phone && !phone) throw new Error("Phone has to be a Pakistan mobile number.");
  const roles = roleList(input.roleCodes);
  if (roles.length === 0) throw new Error("Pick at least one role.");
  const problem = passwordProblem(input.temporaryPassword, username);
  if (problem) throw new Error(problem);
  const primary = await roleId(db, roles[0]!);
  const passwordHash = await hashPassword(input.temporaryPassword);
  const inserted = await db.query<{ id: string }>(
    `
    INSERT INTO users (
      email, username, phone, display_name, role_id, kind, is_active, can_sign_in,
      password_hash, must_change_password, password_changed_at
    )
    VALUES (NULL, $1, $2, $3, $4::bigint, 'person', true, true, $5, true, now())
    RETURNING id::text AS id
    `,
    [username, phone, displayName, primary, passwordHash],
  );
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error("The user was not saved.");
  for (const code of roles.slice(1)) {
    await db.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1::bigint, $2::bigint) ON CONFLICT DO NOTHING`,
      [id, await roleId(db, code)],
    );
  }
  await writeAudit(db, input.actorId, id, "insert", "staff user added", {
    username,
    phone,
    roles,
    must_change_password: true,
  });
  return id;
}

export async function setStaffRoles(
  db: Db,
  input: { actorId: string; userId: string; roleCodes: readonly string[] },
): Promise<void> {
  const roles = roleList(input.roleCodes);
  if (roles.length === 0) throw new Error("Pick at least one role.");
  const current = await db.query<{ can_sign_in: boolean; notes: string | null }>(
    `SELECT can_sign_in, notes FROM users WHERE id = $1::bigint AND kind = 'person'`,
    [input.userId],
  );
  const row = current.rows[0];
  if (!row) throw new Error("That user was not found.");
  if (!row.can_sign_in) throw new Error("That system user cannot be changed here.");
  if (!roles.includes("owner") && (await otherRealOwners(db, input.userId)) < 1) {
    const stillOwner = await db.query(
      `
      SELECT 1
      FROM user_roles AS ur
      JOIN roles AS r ON r.id = ur.role_id AND r.code = 'owner'
      JOIN users AS u ON u.id = ur.user_id
      WHERE ur.user_id = $1::bigint
        AND u.can_sign_in
        AND u.password_hash IS NOT NULL
        AND coalesce(u.notes, '') NOT LIKE 'EXAMPLE:%'
      `,
      [input.userId],
    );
    if ((stillOwner.rowCount ?? stillOwner.rows.length) > 0) {
      throw new Error("The last owner who can sign in has to keep the Owner role.");
    }
  }
  for (const code of roles) {
    await db.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1::bigint, $2::bigint) ON CONFLICT DO NOTHING`,
      [input.userId, await roleId(db, code)],
    );
  }
  await db.query(
    `
    DELETE FROM user_roles
    WHERE user_id = $1::bigint
      AND role_id NOT IN (SELECT id FROM roles WHERE code = ANY($2::text[]))
    `,
    [input.userId, roles],
  );
  await writeAudit(db, input.actorId, input.userId, "update", "roles changed", { roles });
}

export async function setStaffActive(
  db: Db,
  input: { actorId: string; userId: string; active: boolean },
): Promise<void> {
  if (input.actorId === input.userId && !input.active) {
    throw new Error("You cannot deactivate your own sign-in.");
  }
  const current = await db.query<{ can_sign_in: boolean }>(
    `SELECT can_sign_in FROM users WHERE id = $1::bigint AND kind = 'person'`,
    [input.userId],
  );
  if (!current.rows[0]) throw new Error("That user was not found.");
  if (!current.rows[0].can_sign_in) throw new Error("That system user cannot be changed here.");
  if (!input.active && (await otherRealOwners(db, input.userId)) < 1) {
    const isRealOwner = await db.query(
      `
      SELECT 1
      FROM users AS u
      JOIN user_roles AS ur ON ur.user_id = u.id
      JOIN roles AS r ON r.id = ur.role_id AND r.code = 'owner'
      WHERE u.id = $1::bigint
        AND u.can_sign_in
        AND u.password_hash IS NOT NULL
        AND coalesce(u.notes, '') NOT LIKE 'EXAMPLE:%'
      `,
      [input.userId],
    );
    if ((isRealOwner.rowCount ?? isRealOwner.rows.length) > 0) {
      throw new Error("The last owner who can sign in has to stay active.");
    }
  }
  await db.query(`UPDATE users SET is_active = $2 WHERE id = $1::bigint`, [input.userId, input.active]);
  if (!input.active) await revokeUserSessions(db, input.userId);
  await writeAudit(db, input.actorId, input.userId, "update", input.active ? "user reactivated" : "user deactivated", {
    is_active: input.active,
  });
}

export async function resetStaffPassword(
  db: Db,
  input: { actorId: string; userId: string; temporaryPassword: string },
): Promise<void> {
  const rows = await db.query<{ username: string; can_sign_in: boolean }>(
    `SELECT username, can_sign_in FROM users WHERE id = $1::bigint AND kind = 'person'`,
    [input.userId],
  );
  const user = rows.rows[0];
  if (!user) throw new Error("That user was not found.");
  if (!user.can_sign_in) throw new Error("That system user cannot sign in.");
  const problem = passwordProblem(input.temporaryPassword, user.username);
  if (problem) throw new Error(problem);
  const passwordHash = await hashPassword(input.temporaryPassword);
  await db.query(
    `
    UPDATE users
    SET password_hash = $2,
        must_change_password = true,
        password_changed_at = now(),
        failed_login_count = 0,
        locked_until = NULL
    WHERE id = $1::bigint
    `,
    [input.userId, passwordHash],
  );
  await revokeUserSessions(db, input.userId);
  await writeAudit(db, input.actorId, input.userId, "update", "temporary password set", {
    must_change_password: true,
  });
}

export async function realOwnerExists(db: Db): Promise<boolean> {
  const rows = await db.query<{ n: number }>(
    `
    SELECT count(*)::int AS n
    FROM users AS u
    JOIN user_roles AS ur ON ur.user_id = u.id
    JOIN roles AS r ON r.id = ur.role_id AND r.code = 'owner'
    WHERE u.is_active
      AND u.can_sign_in
      AND u.password_hash IS NOT NULL
      AND coalesce(u.notes, '') NOT LIKE 'EXAMPLE:%'
      AND coalesce(u.email, '') NOT LIKE '%.placeholder@selection.pk'
    `,
  );
  return (rows.rows[0]?.n ?? 0) > 0;
}

export async function createOwnerAccount(
  db: Db,
  input: { displayName: string; username: string; phone: string | null; password: string },
): Promise<void> {
  if (await realOwnerExists(db)) {
    throw new Error("An owner who can sign in already exists. Add another from the Users screen.");
  }
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error("A name is required.");
  const username = input.username.trim().toLowerCase();
  const nameError = usernameProblem(username);
  if (nameError) throw new Error(nameError);
  const phone = input.phone ? normalizePkPhone(input.phone) : null;
  if (input.phone && !phone) throw new Error("Phone has to be a Pakistan mobile number.");
  const problem = passwordProblem(input.password, username);
  if (problem) throw new Error(problem);
  const role = await roleId(db, "owner");
  const passwordHash = await hashPassword(input.password);
  await db.query(
    `
    INSERT INTO users (
      email, username, phone, display_name, role_id, kind, is_active, can_sign_in,
      password_hash, must_change_password, password_changed_at, notes
    )
    VALUES (NULL, $1, $2, $3, $4::bigint, 'person', true, true, $5, false, now(), 'Created by pnpm user:create-owner.')
    `,
    [username, phone, displayName, role, passwordHash],
  );
}
