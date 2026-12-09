export function NotBuilt({
  title,
  purpose,
  phase,
}: {
  title: string;
  purpose: string;
  phase: string;
}) {
  return (
    <article className="panel">
      <p className="eyebrow">Not built yet</p>
      <h1>{title}</h1>
      <p>{purpose}</p>
      <p className="muted">
        Planned in {phase}. This page is a navigation placeholder from the Phase 0 wireframes.
      </p>
    </article>
  );
}
