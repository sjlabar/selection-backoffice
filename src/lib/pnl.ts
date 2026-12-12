import { query } from "@/lib/db";
import { PNL_MONEY_KEYS, zeroPnl, type PnlFigures } from "@/lib/pnl-format";

export type PnlGap = {
  kind: string;
  label: string;
  amount: string | null;
  units: number | null;
  href: string;
};

const FIGURE_SQL = PNL_MONEY_KEYS.map((key) => `${key}::text AS ${key}`).join(",\n         ");

export async function loadPnlMonth(month: string): Promise<PnlFigures> {
  const rows = await query<PnlFigures>(
    `
    SELECT month::text AS month,
           ${FIGURE_SQL}
    FROM pnl_month
    WHERE month = $1::date
    `,
    [`${month}-01`],
  );
  const row = rows[0];
  if (!row) return zeroPnl(month);
  return { ...row, month };
}

export async function listPnlGaps(month: string): Promise<PnlGap[]> {
  return query<PnlGap>(
    `
    SELECT kind,
           label,
           amount::text AS amount,
           units,
           href
    FROM pnl_data_gaps
    WHERE month = $1::date
    ORDER BY kind, label
    `,
    [`${month}-01`],
  );
}
