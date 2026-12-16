// Payment / Receipt / Contra / Journal voucher print (pure HTML builder, no browser APIs, so it is
// unit-tested in Node). The data comes from GET /api/financial/voucher-print/<id>/, which already
// masks every bank account number; `settings` (Settings → voucher print options, same endpoint)
// decides which fields appear.
import { amountInWords } from '../billing/billFields.js';
import { maskAccountNumber } from './bankAccounts.js';

export const VOUCHER_PRINT_FIELDS = [
  ['payee', 'Payee / Received From'],
  ['amount_in_words', 'Amount in words'],
  ['pay_mode', 'Payment mode'],
  ['bank_name', 'Bank name'],
  ['account_holder', 'Account holder name'],
  ['account_number', 'Account number (masked)'],
  ['ifsc_code', 'IFSC code'],
  ['branch_name', 'Bank branch'],
  ['reference', 'Transaction reference / UTR'],
  ['narration', 'Narration'],
  ['accounts', 'Account lines'],
  ['bills', 'Bills settled'],
  ['prepared_by', 'Prepared by'],
  ['signature', 'Authorised signature'],
];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}-${m[2]}-${m[1]}` : (iso || '');
};

const MODE_LABEL = { Bank: 'Bank Transfer', UPI: 'UPI', Card: 'Card', Cheque: 'Cheque', Cash: 'Cash' };

export function buildVoucherPrintHtml(doc, { store = {}, settings = {}, currency = '₹' } = {}) {
  const on = (k) => settings[k] !== false;
  const sym = /^[A-Za-z.]{2,}$/.test(currency) ? `${currency} ` : currency;
  const money = (n) => `${sym}${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const type = doc.voucher_type;
  const isReceipt = type === 'RV';
  const isContra = type === 'CV';
  const storeName = store.display_name || store.name || '';
  const address = store.document_address || [store.address, store.city, store.state, store.pin_code].filter(Boolean).join(', ');
  const contact = [store.phone && `Ph: ${store.phone}`, store.email, store.gstin && `GSTIN: ${store.gstin}`].filter(Boolean).join(' · ');
  const payeeLabel = isReceipt ? 'Received From' : isContra ? 'Description' : 'Paid To (Payee)';

  const bankBlock = (title, bank, extra = []) => {
    if (!bank) return '';
    const rows = [
      on('bank_name') && ['Bank Name', bank.bank_name],
      on('account_holder') && ['Account Holder', bank.account_holder || '—'],
      on('account_number') && ['Account No', maskAccountNumber(bank.account_number_masked) || '—'],
      on('ifsc_code') && ['IFSC Code', bank.ifsc_code || '—'],
      on('branch_name') && ['Branch', bank.branch_name || '—'],
      ...extra,
    ].filter(Boolean);
    if (!rows.length) return '';
    return `<div class="bank"><div class="bank-title">${esc(title)}</div><table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table></div>`;
  };

  // Money lines: one block per bank line (Bank / UPI / Card / Cheque), plus Cash as a plain row.
  const payments = doc.payments || [];
  let moneyHtml = '';
  if (isContra && doc.transfer) {
    const side = (list, title) => list.map((l) => (l.bank ? bankBlock(`${title}: ${l.name}`, l.bank)
      : `<div class="bank"><div class="bank-title">${esc(title)}</div><table><tr><th>Account</th><td>${esc(`${l.code} - ${l.name}`)}</td></tr></table></div>`)).join('');
    const utr = payments.map((p) => p.reference).filter(Boolean).join(', ');
    moneyHtml = `<div class="banks">${side(doc.transfer.source || [], 'Transfer From (Source)')}${side(doc.transfer.destination || [], 'Transfer To (Destination)')}</div>`
      + (on('reference') && utr ? `<p class="kv"><b>Transaction Ref / UTR:</b> ${esc(utr)}</p>` : '');
  } else {
    const blocks = payments.map((p) => {
      const mode = MODE_LABEL[p.mode] || p.mode;
      const extra = [
        on('pay_mode') && ['Payment Mode', mode],
        ['Amount', money(p.amount)],
        on('reference') && p.reference && ['Ref / UTR', p.reference],
      ].filter(Boolean);
      if (p.bank) return bankBlock(isReceipt ? 'Received In (Bank Account)' : 'Paid From (Bank Account)', p.bank, extra);
      return `<div class="bank"><div class="bank-title">${esc(mode)}</div><table>${extra.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}<tr><th>Account</th><td>${esc(p.account_name)}</td></tr></table></div>`;
    });
    moneyHtml = blocks.length ? `<div class="banks">${blocks.join('')}</div>` : '';
  }

  const accountLines = isContra ? [] : (doc.accounts || []);
  const accountsHtml = on('accounts') && accountLines.length ? `
    <table class="lines"><thead><tr><th>#</th><th>Account</th><th>Particulars</th><th class="r">Amount</th></tr></thead><tbody>
    ${accountLines.map((a, i) => `<tr><td>${i + 1}</td><td>${esc(`${a.code} - ${a.name}`)}</td><td>${esc(a.memo)}</td><td class="r">${money(a.amount)}</td></tr>`).join('')}
    </tbody><tfoot><tr><td colspan="3" class="r"><b>Total</b></td><td class="r"><b>${money(doc.amount)}</b></td></tr></tfoot></table>` : '';
  const billsHtml = on('bills') && (doc.bills || []).length
    ? `<p class="kv"><b>Bills settled:</b> ${(doc.bills || []).map((b) => `${esc(b.number)} (${money(b.amount)})`).join(', ')}</p>` : '';
  const status = doc.status && doc.status !== 'POSTED'
    ? `<div class="status">${esc(doc.status)}${doc.reversed_by ? ` — reversed by ${esc(doc.reversed_by)}` : ''}</div>` : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(doc.title)} ${esc(doc.voucher_no)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; margin: 0; }
  .head { text-align: center; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 10px; }
  .head h1 { font-size: 18px; margin: 0; } .head .sub { font-size: 11px; color: #333; }
  .title { display: flex; justify-content: space-between; align-items: center; margin: 8px 0; }
  .title h2 { font-size: 16px; margin: 0; letter-spacing: 1px; text-transform: uppercase; }
  .meta td { padding: 2px 10px 2px 0; } .meta th { text-align: left; padding: 2px 6px 2px 0; color: #444; font-weight: 600; }
  .amount { border: 1px solid #111; padding: 6px 10px; margin: 8px 0; display: flex; justify-content: space-between; font-size: 14px; }
  .banks { display: flex; flex-wrap: wrap; gap: 10px; margin: 8px 0; }
  .bank { border: 1px solid #999; border-radius: 4px; padding: 6px 8px; min-width: 46%; flex: 1; break-inside: avoid; }
  .bank-title { font-weight: 700; font-size: 11px; text-transform: uppercase; margin-bottom: 4px; color: #333; }
  .bank th { text-align: left; font-weight: 600; color: #444; padding: 1px 8px 1px 0; width: 110px; } .bank td { font-family: 'Courier New', monospace; font-weight: 700; }
  table.lines { width: 100%; border-collapse: collapse; margin: 8px 0; } table.lines th, table.lines td { border: 1px solid #999; padding: 4px 6px; }
  table.lines th { background: #f1f1f1; text-align: left; } .r { text-align: right; }
  .kv { margin: 6px 0; } .status { color: #b91c1c; font-weight: 700; font-size: 13px; }
  .sign { display: flex; justify-content: space-between; margin-top: 48px; } .sign div { border-top: 1px solid #111; padding-top: 4px; min-width: 160px; text-align: center; }
  .foot { margin-top: 18px; font-size: 10px; color: #666; text-align: center; }
</style></head><body>
<div class="head">${storeName ? `<h1>${esc(storeName)}</h1>` : ''}${address ? `<div class="sub">${esc(address)}</div>` : ''}${contact ? `<div class="sub">${esc(contact)}</div>` : ''}</div>
<div class="title"><h2>${esc(doc.title)}</h2>${status}</div>
<table class="meta"><tr><th>Voucher No</th><td><b>${esc(doc.voucher_no)}</b></td><th>Date</th><td><b>${esc(fmtDate(doc.date))}</b></td></tr>
${doc.reference ? `<tr><th>Reference No</th><td>${esc(doc.reference)}</td>${doc.branch ? `<th>Branch</th><td>${esc(doc.branch)}</td>` : '<td></td><td></td>'}</tr>` : ''}
${on('payee') && doc.party ? `<tr><th>${esc(payeeLabel)}</th><td colspan="3"><b>${esc(doc.party)}</b></td></tr>` : ''}
</table>
<div class="amount"><span>Amount</span><b>${money(doc.amount)}</b></div>
${on('amount_in_words') ? `<p class="kv"><b>Amount in words:</b> ${esc(amountInWords(Number(doc.amount) || 0, currency))}</p>` : ''}
${moneyHtml}
${accountsHtml}
${billsHtml}
${on('narration') && doc.narration ? `<p class="kv"><b>Narration:</b> ${esc(doc.narration)}</p>` : ''}
${on('signature') ? `<div class="sign">${on('prepared_by') ? `<div>Prepared by${doc.posted_by ? `: ${esc(doc.posted_by)}` : ''}</div>` : '<span></span>'}<div>${isReceipt ? 'Received by' : 'Receiver\'s Signature'}</div><div>Authorised Signatory</div></div>`
    : (on('prepared_by') && doc.posted_by ? `<p class="kv">Prepared by: ${esc(doc.posted_by)}</p>` : '')}
<div class="foot">Bank account numbers are masked for security.</div>
</body></html>`;
}
