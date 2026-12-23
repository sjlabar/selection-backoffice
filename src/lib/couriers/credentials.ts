import { canonicalCourierCode } from "@/lib/courier-sheet";
import type { CourierCode, CourierSecrets } from "@/lib/couriers/types";

const FIELDS: Record<CourierCode, readonly string[]> = {
  leopards: ["API_KEY", "API_PASSWORD"],
  postex: ["TOKEN"],
  trax: ["API_KEY"],
  tcs: ["CLIENT_ID", "CLIENT_SECRET"],
  mnp: ["USERNAME", "PASSWORD"],
};

const REF_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

export function credentialFields(code: string): readonly string[] | null {
  const canonical = canonicalCourierCode(code);
  if (canonical in FIELDS) return FIELDS[canonical as CourierCode];
  return null;
}

// The database stores the prefix only. Missing names are returned. Values are not.
export function readCourierCredentials(
  code: string,
  ref: string,
  env: NodeJS.ProcessEnv,
): { ok: true; secrets: CourierSecrets } | { ok: false; missing: string[] } {
  const fields = credentialFields(code);
  if (!fields) return { ok: false, missing: [] };
  if (!REF_NAME.test(ref)) return { ok: false, missing: [ref || "(blank credential ref)"] };

  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const field of fields) {
    const name = `${ref}_${field}`;
    const value = env[name]?.trim() ?? "";
    if (!value) missing.push(name);
    else values[field] = value;
  }
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    secrets: { ref, values, secretValues: Object.values(values) },
  };
}
