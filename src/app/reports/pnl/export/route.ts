import { denyRequest } from "@/lib/guard";
import { listPnlGaps, loadPnlMonth } from "@/lib/pnl";
import { parsePnlMonth, pnlToCsv, shiftMonth } from "@/lib/pnl-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const denied = await denyRequest(request);
  if (denied) return denied;
  const month = parsePnlMonth(new URL(request.url).searchParams.get("month") ?? undefined);
  const [current, previous, gaps] = await Promise.all([
    loadPnlMonth(month),
    loadPnlMonth(shiftMonth(month, -1)),
    listPnlGaps(month),
  ]);
  const gapRows = gaps.map((gap) =>
    [gap.kind, gap.label, gap.amount ?? "", gap.href].map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","),
  );
  const csv = `${pnlToCsv(current, previous)}Gap,Detail,Amount,Link\n${gapRows.join("\n")}${gapRows.length ? "\n" : ""}`;
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="pnl-${month}.csv"`,
    },
  });
}
