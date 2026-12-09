import type { Metadata } from "next";
import { NotBuilt } from "@/components/not-built";

export const metadata: Metadata = { title: "Returns" };

export default function ReturnsPage() {
  return (
    <NotBuilt
      title="Returns"
      purpose="A courier return sets a flag only. The order status becomes Returned when the warehouse scans the parcel. Damaged pieces go to location DMG and are not sellable."
      phase="Phase 1 step 5"
    />
  );
}
