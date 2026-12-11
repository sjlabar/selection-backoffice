import { denyRequest } from "@/lib/guard";
import { loadCutover } from "@/lib/cutover-load";
import { reconcileToCsv } from "@/lib/cutover";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const denied = await denyRequest(request);
  if (denied) return denied;
  const csv = reconcileToCsv(await loadCutover());
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="cutover-reconcile.csv"',
    },
  });
}
