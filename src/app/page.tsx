import Link from "next/link";
import { homeCounts, listRoles, type HomeCounts } from "@/lib/catalog";
import { safeDbError } from "@/lib/db";
import { HOME_GROUPS } from "@/lib/nav";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function HomePage() {
  let counts: HomeCounts | null = null;
  let roles: { code: string; name: string; is_placeholder: boolean }[] = [];
  let error: string | null = null;

  try {
    [counts, roles] = await Promise.all([homeCounts(), listRoles()]);
  } catch (err) {
    error = safeDbError(err);
  }

  const placeholders = roles.length > 0 && roles.every((role) => role.is_placeholder);

  return (
    <div className="stack">
      <header>
        <p className="eyebrow">Home</p>
        <h1>Queues</h1>
        <p className="lede">
          {counts
            ? `${counts.orders} orders, ${counts.products} products, and ${counts.skus} SKUs. ${counts.booked_waiting} booked ${counts.booked_waiting === 1 ? "parcel is" : "parcels are"} waiting for pickup. ${counts.cn_pending} prepaid ${counts.cn_pending === 1 ? "parcel still has" : "parcels still have"} no CN. ${counts.courier_not_received} returned by the courier and not received. ${counts.not_found_open} not-found ${counts.not_found_open === 1 ? "scan is" : "scans are"} open.`
            : "The queue counts that need later tables stay blank."}
        </p>
      </header>

      {error ? <p className="error">{error}</p> : null}

      <div className="grid">
        {HOME_GROUPS.map((group) => (
          <section key={group.title} className="panel">
            <h2>{group.title}</h2>
            <ul className="tile-list">
              {group.tiles.map((tile) => {
                const live =
                  tile.live === "openReviews" && counts
                    ? counts.open_reviews
                    : tile.live === "bookedWaiting" && counts
                      ? counts.booked_waiting
                      : tile.live === "cnPending" && counts
                        ? counts.cn_pending
                        : tile.live === "openingReview" && counts
                          ? counts.opening_review
                          : tile.live === "negativeStock" && counts
                            ? counts.negative_or_zero
                            : tile.live === "adjustmentsPending" && counts
                              ? counts.adjustments_pending
                              : tile.live === "syncFailed" && counts
                                ? counts.sync_failed
                                : tile.live === "courierNotReceived" && counts
                                  ? counts.courier_not_received
                                  : tile.live === "notFoundOpen" && counts
                                    ? counts.not_found_open
                                    : null;
                return (
                  <li key={tile.label}>
                    <Link href={tile.href}>{tile.label}</Link>
                    {live === null ? (
                      <span className="count" aria-label="Not built yet">
                        —
                      </span>
                    ) : (
                      <Link href={tile.href} className="count live">
                        {live}
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>

      <section className="panel">
        <h2>Roles</h2>
        <p className="muted">
          {placeholders
            ? "These five roles are placeholders. The owner has not finalised them, so they are rows you can change."
            : "Roles are stored in the database."}
        </p>
        {roles.length > 0 ? (
          <ul className="roles">
            {roles.map((role) => (
              <li key={role.code}>{role.name}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">Role names appear here once the database is migrated.</p>
        )}
      </section>
    </div>
  );
}
