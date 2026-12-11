import { changeOwnPassword } from "@/app/account/password/actions";
import { getSession } from "@/lib/session";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Password" };

function message(code: string | undefined): string | null {
  if (!code) return null;
  if (code === "form") return "This form expired. Submit it again.";
  if (code === "match") return "The new password and the confirmation do not match.";
  return code;
}

export default async function PasswordPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;
  const session = await getSession();

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Account</p>
        <h1>Password</h1>
        <p className="lede">
          {session?.mustChangePassword
            ? "This password is temporary. Choose a new one before using the rest of the app."
            : "Choose a new password. Other browsers will be signed out."}
        </p>
      </header>
      {message(error) ? <p className="error">{message(error)}</p> : null}
      <form className="form-grid panel" action={changeOwnPassword}>
        <CsrfField />
        <label>
          Current password
          <input name="current_password" type="password" autoComplete="current-password" required />
        </label>
        <label>
          New password
          <input name="next_password" type="password" autoComplete="new-password" required minLength={10} />
        </label>
        <label>
          Confirm new password
          <input name="confirm_password" type="password" autoComplete="new-password" required minLength={10} />
        </label>
        <div className="form-actions">
          <button type="submit">Save password</button>
        </div>
      </form>
    </div>
  );
}
