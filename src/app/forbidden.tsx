import Link from "next/link";

export default function Forbidden() {
  return (
    <div className="stack">
      <header>
        <p className="eyebrow">403</p>
        <h1>You cannot open this</h1>
        <p className="lede">Your roles do not include this screen. Ask the Owner if you need it.</p>
      </header>
      <p>
        <Link href="/">Back to home</Link>
      </p>
    </div>
  );
}
