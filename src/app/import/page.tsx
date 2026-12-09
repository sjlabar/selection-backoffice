import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Import" };

export default function ImportPage() {
  return (
    <NotBuilt
      title="Import"
      purpose="One-time history load. A dry run writes nothing. The same file imported again does not duplicate rows. Sheet cleanup stays outside this app."
      phase="Phase 1 step 6"
    />
  );
}
