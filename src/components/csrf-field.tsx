import { getSession } from "@/lib/session";

export async function CsrfField() {
  const session = await getSession();
  if (!session) return null;
  return <input type="hidden" name="csrf" value={session.csrfToken} />;
}
