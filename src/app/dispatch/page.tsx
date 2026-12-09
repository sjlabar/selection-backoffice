import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Dispatch" };

export default function DispatchPage() {
  return (
    <NotBuilt
      title="Dispatch"
      purpose="Book a parcel, print the loadsheet, then hand it over. The order becomes Dispatched at pickup, not when the CN is booked. Prepaid orders may go out with CN pending. Hand delivery needs a note. Sonic is an active courier."
      phase="Phase 1 step 3"
    />
  );
}
