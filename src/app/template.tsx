import { headers } from "next/headers";
import { forbidden } from "next/navigation";
import { decideAccess } from "@/lib/access";
import { getSession, type SessionUser } from "@/lib/session";

// forbidden() has to run below the root layout. Thrown from the root layout,
// it returns 403 with an empty page and never renders forbidden.tsx.
export default async function Template({ children }: Readonly<{ children: React.ReactNode }>) {
  const path = (await headers()).get("x-selection-path") ?? "/";
  let session: SessionUser | null = null;
  try {
    session = await getSession();
  } catch {
    return children;
  }
  if (decideAccess(session, path).type === "forbidden") forbidden();
  return children;
}
