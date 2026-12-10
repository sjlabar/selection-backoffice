import { withTransaction } from "@/lib/db";
import { readCutover, roleMayViewCutover, type CutoverReconcile } from "@/lib/cutover";

export function loadCutover(): Promise<CutoverReconcile> {
  return withTransaction((client) => readCutover(client));
}

export function viewerMaySeeCutover(role: string): Promise<boolean> {
  return withTransaction((client) => roleMayViewCutover(client, role));
}
