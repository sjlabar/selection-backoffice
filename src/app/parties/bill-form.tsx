"use client";

import { useState } from "react";
import { balanceAfterCredit, billTypeLabel, creditLimitWarning, PARTY_BILL_TYPES } from "@/lib/party-format";

export type BillPartyChoice = {
  id: string;
  code: string;
  name: string;
  balance: number;
  limit: number | null;
  isBuyer: boolean;
};

export type BillAccountChoice = {
  code: string;
  name: string;
};

type LineDefault = {
  id: string;
  sku: string;
  qty: string;
  rate: string;
  below: boolean;
  rateOk: boolean;
  location: string;
};

type PayDefault = {
  account: string;
  amount: string;
  offset: boolean;
  note: string;
  reference: string;
};

export type BillFormDefaults = {
  billId: string | null;
  billType: string;
  billDate: string;
  partyId: string;
  walkInName: string;
  originalBillNo: string;
  discount: string;
  notes: string;
  previousNet: number;
  editing: boolean;
  lines: LineDefault[];
  payments: PayDefault[];
};

const EMPTY_LINE: LineDefault = { id: "", sku: "", qty: "", rate: "", below: false, rateOk: false, location: "WH" };
const EMPTY_PAY: PayDefault = { account: "CASH", amount: "", offset: false, note: "", reference: "" };

function money(raw: string): number {
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) ? value : 0;
}

export function BillForm({
  action,
  parties,
  accounts,
  defaults,
  submitLabel,
  csrfToken,
}: {
  action: (formData: FormData) => void | Promise<void>;
  parties: BillPartyChoice[];
  accounts: BillAccountChoice[];
  defaults: BillFormDefaults;
  submitLabel: string;
  csrfToken: string;
}) {
  const [billType, setBillType] = useState(defaults.billType);
  const [partyId, setPartyId] = useState(defaults.partyId);
  const [discount, setDiscount] = useState(defaults.discount);
  const [lines, setLines] = useState<LineDefault[]>(
    defaults.lines.length > 0 ? defaults.lines : [EMPTY_LINE, EMPTY_LINE, EMPTY_LINE, EMPTY_LINE],
  );
  const [payments, setPayments] = useState<PayDefault[]>(
    defaults.payments.length > 0 ? defaults.payments : [EMPTY_PAY, { ...EMPTY_PAY, account: "BANK" }],
  );

  const lineBill = billType === "credit_sale" || billType === "cash_sale" || billType === "return";
  const takesMoney = billType === "cash_sale" || billType === "payment";
  const subtotal = lines.reduce((sum, line) => sum + money(line.qty) * money(line.rate), 0);
  const net = lineBill ? Math.max(0, subtotal - money(discount)) : payments.reduce((sum, pay) => sum + money(pay.amount), 0);
  const party = parties.find((item) => item.id === partyId) ?? null;
  const balanceAfter =
    billType === "credit_sale" && party
      ? balanceAfterCredit({
          currentBalance: party.balance,
          net,
          previousNet: defaults.previousNet,
          editing: defaults.editing,
        })
      : null;
  const warning = balanceAfter === null ? null : creditLimitWarning(balanceAfter, party?.limit ?? null);

  function updateLine(index: number, patch: Partial<LineDefault>) {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...patch } : line)));
  }

  function updatePay(index: number, patch: Partial<PayDefault>) {
    setPayments((current) => current.map((pay, i) => (i === index ? { ...pay, ...patch } : pay)));
  }

  return (
    <form action={action} className="stack">
      <input type="hidden" name="csrf" value={csrfToken} />
      {defaults.billId ? <input type="hidden" name="bill_id" value={defaults.billId} /> : null}
      <section className="panel">
        <div className="form-grid">
          <p>
            <label htmlFor="bill_type">Type</label>
            <select id="bill_type" name="bill_type" value={billType} onChange={(event) => setBillType(event.target.value)}>
              {PARTY_BILL_TYPES.map((type) => (
                <option key={type} value={type}>
                  {billTypeLabel(type)}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="bill_date">Date</label>
            <input id="bill_date" name="bill_date" type="date" required defaultValue={defaults.billDate} />
          </p>
          <p>
            <label htmlFor="party_id">Party</label>
            <select id="party_id" name="party_id" value={partyId} onChange={(event) => setPartyId(event.target.value)}>
              <option value="">Walk-in (cash sale)</option>
              {parties.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.code} {item.name}
                  {item.isBuyer ? "" : " (supplier)"}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="walk_in_name">Walk-in name</label>
            <input id="walk_in_name" name="walk_in_name" defaultValue={defaults.walkInName} placeholder="Cash sale without a party" />
          </p>
          {billType === "return" ? (
            <p>
              <label htmlFor="original_bill_no">Original bill no</label>
              <input id="original_bill_no" name="original_bill_no" defaultValue={defaults.originalBillNo} />
            </p>
          ) : null}
        </div>
      </section>

      {lineBill ? (
        <section className="panel">
          <h2>Lines</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Qty</th>
                  <th>Rate</th>
                  <th>Amount</th>
                  {billType === "return" ? <th>To</th> : null}
                  <th>Confirm</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => (
                  <tr key={line.id || `new-${index}`}>
                    <td>
                      <input type="hidden" name={`line_id_${index}`} value={line.id} />
                      <input
                        name={`line_sku_${index}`}
                        value={line.sku}
                        aria-label={`SKU ${index + 1}`}
                        onChange={(event) => updateLine(index, { sku: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        name={`line_qty_${index}`}
                        value={line.qty}
                        inputMode="numeric"
                        aria-label={`Qty ${index + 1}`}
                        onChange={(event) => updateLine(index, { qty: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        name={`line_rate_${index}`}
                        value={line.rate}
                        inputMode="decimal"
                        aria-label={`Rate ${index + 1}`}
                        onChange={(event) => updateLine(index, { rate: event.target.value })}
                      />
                    </td>
                    <td>{line.qty && line.rate ? (money(line.qty) * money(line.rate)).toFixed(2) : "—"}</td>
                    {billType === "return" ? (
                      <td>
                        <select
                          name={`line_location_${index}`}
                          value={line.location}
                          aria-label={`Location ${index + 1}`}
                          onChange={(event) => updateLine(index, { location: event.target.value })}
                        >
                          <option value="WH">Warehouse</option>
                          <option value="DMG">Damaged</option>
                        </select>
                      </td>
                    ) : null}
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          name={`line_below_${index}`}
                          value="1"
                          checked={line.below}
                          onChange={(event) => updateLine(index, { below: event.target.checked })}
                        />{" "}
                        Below cost
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          name={`line_rate_ok_${index}`}
                          value="1"
                          checked={line.rateOk}
                          onChange={(event) => updateLine(index, { rateOk: event.target.checked })}
                        />{" "}
                        Rate change
                      </label>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            <button
              type="button"
              onClick={() => setLines((current) => [...current, { ...EMPTY_LINE }])}
            >
              Add line
            </button>
          </p>
        </section>
      ) : null}

      <section className="panel">
        <h2>Preview</h2>
        {lineBill ? (
          <p>
            Subtotal {subtotal.toFixed(2)} − discount{" "}
            <input
              name="discount"
              value={discount}
              inputMode="decimal"
              aria-label="Discount"
              onChange={(event) => setDiscount(event.target.value)}
            />{" "}
            = net <strong>{net.toFixed(2)}</strong>
          </p>
        ) : (
          <p>
            Net <strong>{net.toFixed(2)}</strong>
            <input type="hidden" name="discount" value="0" />
          </p>
        )}
        {billType === "credit_sale" ? (
          <p className="muted">Due date is the bill date plus the party terms, or 15 days.</p>
        ) : null}
        {warning ? <p className="banner">{warning}</p> : null}
        <p className="muted">
          Qty above 100, a rate below 100, or qty larger than the rate is blocked. A rate below cost or far from the
          last rate to this party needs the confirm box. The bill is still saved when it only crosses the credit limit.
        </p>
      </section>

      {takesMoney ? (
        <section className="panel">
          <h2>Payments received</h2>
          {payments.map((pay, index) => (
            <div className="form-grid" key={`pay-${index}`}>
              <p>
                <label htmlFor={`pay_account_${index}`}>Account</label>
                <select
                  id={`pay_account_${index}`}
                  name={`pay_account_${index}`}
                  value={pay.account}
                  onChange={(event) => updatePay(index, { account: event.target.value })}
                >
                  <option value="">—</option>
                  {accounts.map((account) => (
                    <option key={account.code} value={account.code}>
                      {account.name}
                    </option>
                  ))}
                </select>
              </p>
              <p>
                <label htmlFor={`pay_amount_${index}`}>Amount</label>
                <input
                  id={`pay_amount_${index}`}
                  name={`pay_amount_${index}`}
                  value={pay.amount}
                  inputMode="decimal"
                  onChange={(event) => updatePay(index, { amount: event.target.value })}
                />
              </p>
              <p>
                <label htmlFor={`pay_ref_${index}`}>Reference</label>
                <input
                  id={`pay_ref_${index}`}
                  name={`pay_ref_${index}`}
                  value={pay.reference}
                  onChange={(event) => updatePay(index, { reference: event.target.value })}
                />
              </p>
              <p>
                <label>
                  <input
                    type="checkbox"
                    name={`pay_offset_${index}`}
                    value="1"
                    checked={pay.offset}
                    onChange={(event) => updatePay(index, { offset: event.target.checked })}
                  />{" "}
                  Offset, not money in
                </label>
                <input
                  name={`pay_note_${index}`}
                  value={pay.note}
                  placeholder="Offset note"
                  aria-label={`Offset note ${index + 1}`}
                  onChange={(event) => updatePay(index, { note: event.target.value })}
                />
              </p>
            </div>
          ))}
          <p className="muted">A cash sale and a payment have to add up to the net. Split across more than one account.</p>
        </section>
      ) : null}

      <section className="panel">
        <p>
          <label htmlFor="notes">Notes</label>
          <input id="notes" name="notes" defaultValue={defaults.notes} />
        </p>
        <p>
          <label>
            <input type="checkbox" name="negative_override" value="1" /> Stock would go below zero. Manager override.
          </label>
          <input name="override_reason" placeholder="Reason, if overriding" />
        </p>
        <p className="form-actions">
          <button type="submit">{submitLabel}</button>
        </p>
        <p className="muted">
          A new bill is stored under your name. An edit, a void, and a negative-stock override
          need the Owner or a Manager, and they are stored under your name.
        </p>
      </section>
    </form>
  );
}
