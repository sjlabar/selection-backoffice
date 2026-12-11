import { decideProductionDoc } from "@/app/production/actions";

import { CsrfField } from "@/components/csrf-field";
export function DecideForm({
  kind,
  id,
  status,
  back,
}: {
  kind: "fabric_purchase" | "lot_charge" | "supplier_payment";
  id: string;
  status: string;
  back: string;
}) {
  if (status === "voided" || status === "approved") {
    if (status === "approved") {
      return (
        <form action={decideProductionDoc} className="inline-form">
          <CsrfField />
          <input type="hidden" name="kind" value={kind} />
          <input type="hidden" name="doc_id" value={id} />
          <input type="hidden" name="action" value="void" />
          <input type="hidden" name="back" value={back} />
          <input name="reason" placeholder="Void reason" required />
          <button type="submit">Void</button>
        </form>
      );
    }
    return null;
  }
  return (
    <form action={decideProductionDoc} className="inline-form">
      <CsrfField />
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="doc_id" value={id} />
      <input type="hidden" name="back" value={back} />
      {status === "draft" ? (
        <>
          <input type="hidden" name="action" value="submit" />
          <button type="submit">Submit</button>
        </>
      ) : (
        <>
          <input name="reason" placeholder="Reason if sending back or voiding" />
          <button type="submit" name="action" value="approve">
            Approve
          </button>
          <button type="submit" name="action" value="send_back">
            Send back
          </button>
          <button type="submit" name="action" value="void">
            Void
          </button>
        </>
      )}
    </form>
  );
}
