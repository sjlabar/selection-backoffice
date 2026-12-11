import { headers } from "next/headers";
import { signIn } from "@/app/login/actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Sign in" };

function message(code: string | undefined): string | null {
  if (code === "locked") return "Too many attempts. Try again in 15 minutes.";
  if (code === "invalid") return "That username or password is wrong.";
  if (code === "form") return "This form expired. Submit it again.";
  return null;
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;
  const next = typeof params.next === "string" ? params.next : "/";
  const csrf = (await headers()).get("x-login-csrf") ?? "";

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Sign in</p>
        <h1>Selection.pk</h1>
        <p className="lede">Staff sign-in. There is no public sign-up. The Owner adds people.</p>
      </header>
      {message(error) ? <p className="error">{message(error)}</p> : null}
      <form className="form-grid panel" action={signIn}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="next" value={next} />
        <label>
          Username or phone
          <input name="identifier" autoComplete="username" required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        <div className="form-actions">
          <button type="submit">Sign in</button>
        </div>
      </form>
    </div>
  );
}
