import { addUser, saveActive, savePassword, saveRoles } from "@/app/users/actions";
import { query, safeDbError } from "@/lib/db";
import { ROLE_CODES, type RoleCode } from "@/lib/permissions";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Users" };

const ROLE_LABEL: Record<RoleCode, string> = {
  owner: "Owner",
  manager: "Manager",
  accountant: "Accountant",
  warehouse: "Warehouse",
  order_team: "Order team",
};

type StaffRow = {
  id: string;
  username: string;
  display_name: string;
  phone: string | null;
  is_active: boolean;
  can_sign_in: boolean;
  must_change_password: boolean;
  example: boolean;
  roles: string[] | null;
};

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function noticeText(code: string): string | null {
  if (code === "added") return "User added. They must change the temporary password at the next sign-in.";
  if (code === "roles") return "Roles saved. Permissions are the union of those roles.";
  if (code === "active") return "Updated.";
  if (code === "password") return "Temporary password set. Their other sessions are signed out.";
  return null;
}

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const notice = noticeText(one(params.notice));
  const error = one(params.error);
  let staff: StaffRow[] = [];
  let loadError: string | null = null;
  try {
    staff = await query<StaffRow>(`
      SELECT u.id::text AS id,
             u.username,
             u.display_name,
             u.phone,
             u.is_active,
             u.can_sign_in,
             u.must_change_password,
             coalesce(u.notes, '') LIKE 'EXAMPLE:%' AS example,
             array_remove(array_agg(r.code ORDER BY r.sort_order), NULL) AS roles
      FROM users AS u
      LEFT JOIN user_roles AS ur ON ur.user_id = u.id
      LEFT JOIN roles AS r ON r.id = ur.role_id
      WHERE u.kind = 'person'
      GROUP BY u.id
      ORDER BY u.can_sign_in DESC, u.display_name
    `);
  } catch (err) {
    loadError = safeDbError(err);
  }

  const people = staff.filter((row) => row.can_sign_in);
  const system = staff.filter((row) => !row.can_sign_in);

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Users</p>
        <h1>Staff</h1>
        <p className="lede">
          Owner only. A person can hold more than one role, and they get the permissions of each.
          Cost and profit stay with Owner. There is no public sign-up. A reset password is temporary
          and must be changed at the next sign-in.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <section className="panel">
        <h2>Add user</h2>
        <form className="form-grid" action={addUser}>
          <CsrfField />
          <label>
            Name
            <input name="display_name" required autoComplete="off" />
          </label>
          <label>
            Username
            <input name="username" required autoComplete="off" />
          </label>
          <label>
            Phone
            <input name="phone" autoComplete="off" placeholder="03XXXXXXXXX, optional" />
          </label>
          <fieldset>
            <legend>Roles</legend>
            {ROLE_CODES.map((code) => (
              <label key={code} className="choice">
                <input type="checkbox" name="role" value={code} />
                {ROLE_LABEL[code]}
              </label>
            ))}
          </fieldset>
          <label>
            Temporary password
            <input name="temporary_password" type="password" required minLength={10} autoComplete="new-password" />
          </label>
          <label>
            Confirm password
            <input name="confirm_password" type="password" required minLength={10} autoComplete="new-password" />
          </label>
          <div className="form-actions">
            <button type="submit">Add user</button>
          </div>
        </form>
      </section>

      <section>
        <h2>People</h2>
        {people.length === 0 ? <p className="muted">No one can sign in yet. Run pnpm user:create-owner for the first Owner.</p> : null}
        <div className="stack">
          {people.map((person) => (
            <article key={person.id} className="panel">
              <h3>
                {person.display_name}{" "}
                <span className="muted">
                  <code>{person.username}</code>
                  {person.phone ? ` · ${person.phone}` : ""}
                </span>
              </h3>
              <p className="muted">
                {person.is_active ? "Active" : "Deactivated"}
                {person.must_change_password ? " · must change password" : ""}
                {person.example ? " · example" : ""}
              </p>
              <form className="form-grid" action={saveRoles}>
                <CsrfField />
                <input type="hidden" name="user_id" value={person.id} />
                <fieldset>
                  <legend>Roles</legend>
                  {ROLE_CODES.map((code) => (
                    <label key={code} className="choice">
                      <input type="checkbox" name="role" value={code} defaultChecked={person.roles?.includes(code)} />
                      {ROLE_LABEL[code]}
                    </label>
                  ))}
                </fieldset>
                <div className="form-actions">
                  <button type="submit">Save roles</button>
                </div>
              </form>
              <form action={saveActive}>
                <CsrfField />
                <input type="hidden" name="user_id" value={person.id} />
                <input type="hidden" name="active" value={person.is_active ? "0" : "1"} />
                <button type="submit">{person.is_active ? "Deactivate" : "Reactivate"}</button>
              </form>
              <form className="form-grid" action={savePassword}>
                <CsrfField />
                <input type="hidden" name="user_id" value={person.id} />
                <label>
                  Temporary password
                  <input name="temporary_password" type="password" required minLength={10} autoComplete="new-password" />
                </label>
                <label>
                  Confirm
                  <input name="confirm_password" type="password" required minLength={10} autoComplete="new-password" />
                </label>
                <div className="form-actions">
                  <button type="submit">Reset password</button>
                </div>
              </form>
            </article>
          ))}
        </div>
      </section>

      {system.length > 0 ? (
        <section className="panel">
          <h2>System users</h2>
          <p className="muted">
            These rows are for import commands. They cannot sign in, and this screen does not change them.
          </p>
          <ul className="roles">
            {system.map((row) => (
              <li key={row.id}>
                {row.display_name} ({row.username})
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
