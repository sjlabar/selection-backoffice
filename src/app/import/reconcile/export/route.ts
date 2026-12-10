import { loadCutover, viewerMaySeeCutover } from "@/lib/cutover-load";
import { parseViewerRole, reconcileToCsv } from "@/lib/cutover";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const role = parseViewerRole(new URL(request.url).searchParams.get("as") ?? undefined);
  if (!role) {
    return new Response("The cutover reconcile is for the Manager and the Owner.\n", { status: 403 });
  }
  const allowed = await viewerMaySeeCutover(role);
  if (!allowed) {
    return new Response("The cutover reconcile is for the Manager and the Owner.\n", { status: 403 });
  }
  const csv = reconcileToCsv(await loadCutover());
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="cutover-reconcile.csv"',
    },
  });
}
