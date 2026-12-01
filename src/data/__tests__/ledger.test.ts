import { describe, it, expect } from 'vitest';
import { DEFAULT_ACCOUNTS, chartUpgrade, type Account } from '../finance';
import { buildLedger, balances, profitAndLoss, balanceSheet, gstReturn, accountLedger, aged, spread, payrollDue, payrollLines, payrollSplit, splitByShare } from '../ledger';

const accounts: Account[] = DEFAULT_ACCOUNTS.map((a, i) => ({ ...a, id: i + 1, company_id: 1, archived: false, opening_balance: 0 }));
const id = (code: string) => accounts.find(a => a.code === code)!.id;
const line = (description: string, qty: number, price: number, tax = 9, account_id: number | null = null) =>
  ({ description, quantity: qty, unit_price: price, discount_pct: 0, tax_rate: tax, account_id });
const doc = (o: any) => ({ company_id: 1, contact_id: 1, contact_person_id: null, due_date: null, reference: null, currency: 'SGD', tax_inclusive: false,
  discounts: [], subtotal: 0, discount_total: 0, tax_total: 0, total: 0, amount_paid: 0, notes: null, terms: null, source_id: null, ...o });

const input = {
  accounts: accounts.map(a => (a.code === '1000' ? { ...a, opening_balance: 10000, opening_date: '2026-01-01' } : a)),
  docs: [
    doc({ id: 1, doc_type: 'invoice', number: 'INV-1', status: 'partial', issue_date: '2026-05-02', due_date: '2026-06-01', total: 2943, amount_paid: 1000,
      discounts: [{ name: 'Loyalty', kind: 'percent', value: 10 }], lines: [line('Consulting', 10, 250), line('Travel', 1, 500)] }),
    doc({ id: 2, doc_type: 'bill', number: 'BILL-1', status: 'approved', issue_date: '2026-05-03', total: 109, lines: [line('Paper', 1, 100, 9, id('6300'))] }),
    doc({ id: 3, doc_type: 'expense', number: 'EXP-1', status: 'approved', issue_date: '2026-05-04', employee_id: 7, total: 50, lines: [line('Taxi', 1, 50, 0, id('6400'))] }),
    doc({ id: 4, doc_type: 'invoice', number: 'INV-DRAFT', status: 'draft', issue_date: '2026-05-05', lines: [line('x', 1, 999)] }),
    doc({ id: 5, doc_type: 'invoice', number: 'INV-0', status: 'sent', issue_date: '2026-05-06', lines: [line('Export', 1, 1000, 0)] }),
  ],
  payments: [
    { id: 1, direction: 'in' as const, number: 'RCT-1', contact_id: 1, payment_date: '2026-05-10', amount: 1000, account_id: null },
    { id: 2, direction: 'out' as const, number: 'PAY-1', contact_id: null, payment_date: '2026-05-11', amount: 50, account_id: id('1000') },
  ],
  allocations: [{ payment_id: 1, document_id: 1, amount: 1000 }, { payment_id: 2, document_id: 3, amount: 50 }],
  payroll: [{ id: 1, period_year: 2026, period_month: 5, pay_date: '2026-05-31', status: 'finalised', total_gross: 5000, total_deductions: 1000, total_employer: 850, total_net: 4000 }],
  journals: [{ id: 1, number: 'JNL-1', journal_date: '2026-05-20', memo: 'Bank fee', lines: [{ account_id: id('6900'), debit: 10, credit: 0 }, { account_id: id('1000'), debit: 0, credit: 10 }] }],
};

describe('ledger', () => {
  const entries = buildLedger(input as any);
  it('every entry balances and drafts are left out', () => {
    for (const e of entries) {
      const d = e.lines.reduce((s, l) => s + l.debit, 0), c = e.lines.reduce((s, l) => s + l.credit, 0);
      expect(Math.round(d * 100)).toBe(Math.round(c * 100));
    }
    expect(entries.find(e => e.ref === 'INV-DRAFT')).toBeUndefined();
  });

  it('profit and loss', () => {
    const pl = profitAndLoss(input.accounts, entries, '2026-05-01', '2026-05-31');
    expect(pl.totalIncome).toBe(2700 + 1000);                // sales net of discount, without GST
    expect(pl.totalExpenses).toBe(100 + 50 + 5000 + 850 + 10);
    expect(pl.profit).toBe(3700 - 6010);
  });

  it('balance sheet balances, with the right control accounts', () => {
    const bs = balanceSheet(input.accounts, entries, '2026-05-31');
    expect(bs.balanced).toBe(true);
    const bal = (code: string) => balances(input.accounts, entries, undefined, '2026-05-31').find(b => b.account.code === code)!.balance;
    expect(bal('1100')).toBe(2943 - 1000 + 1000);            // two invoices still owed in part
    expect(bal('2000')).toBe(109);                           // bill unpaid
    expect(bal('2300')).toBe(0);                             // staff claim paid back
    expect(bal('1000')).toBe(10000 + 1000 - 50 - 10);          // net pay is owed until it's paid
    expect(bal('2200')).toBe(4000);
    expect(bal('2100')).toBe(243 - 9);                        // GST owed
    expect(bal('2210')).toBe(1000);                           // employee's CPF owed (no payslips: all deductions)
    expect(bal('2220')).toBe(850);                            // employer's CPF owed
  });

  it('GST return boxes', () => {
    const g = gstReturn(input.docs as any, '2026-05-01', '2026-05-31');
    expect(g).toMatchObject({ box1_standard: 2700, box2_zero: 1000, box4_total: 3700, box5_purchases: 100, box6_output_tax: 243, box7_input_tax: 9, box8_net: 234 });
  });

  it('account history and aged receivables', () => {
    const h = accountLedger(input.accounts.find(a => a.code === '1100')!, entries, '2026-05-05');
    expect(h.opening).toBe(2943);
    expect(h.closing).toBe(2943 - 1000 + 1000);
    const a = aged(input.docs as any, 'receivable', '2026-07-15');
    expect(a.totals.d31_60).toBe(1943);
  });

  it('payroll still to pay: net salaries and CPF, paid oldest first', () => {
    const more = { ...input, payroll: [...input.payroll, { ...input.payroll[0], id: 2, period_month: 6, pay_date: '2026-06-30' }],
      journals: [...input.journals,
        { id: 2, number: 'J2', journal_date: '2026-06-01', memo: 'Salaries May', lines: [{ account_id: id('2200'), debit: 4000, credit: 0 }, { account_id: id('1000'), debit: 0, credit: 4000 }] },
        { id: 3, number: 'J3', journal_date: '2026-06-14', memo: 'CPF part', lines: [{ account_id: id('2210'), debit: 1000, credit: 0 }, { account_id: id('1000'), debit: 0, credit: 1000 }] }] };
    const due = payrollDue(more as any, buildLedger(more as any));
    expect(due.map(d => [d.netDue, d.statDue])).toEqual([[0, 850], [4000, 1850]]);
  });

  it('spreads amounts to the cent', () => {
    expect(spread(100, [1, 1, 1])).toEqual([33.34, 33.33, 33.33]);
  });

  it('splits payroll into director / employee pay, employee and employer CPF, and SDL', () => {
    const split = payrollSplit([
      { employee_id: 1, gross_pay: 3000, deductions_json: [{ componentCode: 'DEDUCTION_CPF', amount: 600 }, { componentCode: 'DEDUCTION_CDAC', amount: 1 }],
        employer_json: [{ componentCode: 'COST_CPF_EMPLOYER', amount: 510 }, { componentCode: 'COST_SDL_EMPLOYER', amount: 7.5 }] },
      { employee_id: 2, gross_pay: 2000, deductions_json: [{ componentCode: 'DEDUCTION_CPF', amount: 399 }],
        employer_json: [{ componentCode: 'COST_CPF_EMPLOYER', amount: 332.5 }] },
    ], new Set([2]));
    expect(split).toEqual({ directorGross: 2000, eeCpf: 999, erCpf: 842.5, sdl: 7.5 });
    const run = { ...input.payroll[0], split };
    const lines = payrollLines(run as any, accounts);
    const on = (code: string) => lines.filter(l => l.account_id === id(code)).reduce((t, l) => t + l.debit - l.credit, 0);
    expect([on('6000'), on('6005'), on('6010'), on('6015')]).toEqual([3000, 2000, 842.5, 7.5]); // SDL keeps its cents, as the CPF portal does
    expect([on('2200'), on('2210'), on('2220'), on('2230')]).toEqual([-4000, -999, -842.5, -8.5]);
    const due = payrollDue({ accounts, payroll: [run] } as any, buildLedger({ ...input, payroll: [run] } as any));
    expect(due[0].statDue).toBe(1850);
    expect(splitByShare(1850, due[0].statParts).map(p => p.amount)).toEqual([998.73, 842.27, 8.5]);
  });

  it('staff claims paid in a payroll run are booked to their category, not to salaries', () => {
    const run = { ...input.payroll[0], reimbursements: [{ category: 'Training', amount: 200 }, { category: 'Meals', amount: 50 }] };
    const lines = payrollLines(run as any, accounts);
    const debits = lines.filter(l => l.debit > 0).map(l => [l.description, l.debit]);
    expect(debits.some(d => String(d[0]).startsWith('Staff claims'))).toBe(true);
    const total = lines.reduce((t, l) => t + l.debit - l.credit, 0);
    expect(Math.round(total * 100)).toBe(0);                          // still balances
    const plain = payrollLines(input.payroll[0] as any, accounts);
    const sum = (ls: typeof lines) => ls.filter(l => l.debit > 0).reduce((t, l) => t + l.debit, 0);
    expect(Math.round(sum(lines) * 100)).toBe(Math.round(sum(plain) * 100));   // the same total cost, split differently
  });

  it('upgrades an older chart of accounts once', () => {
    const old = accounts.filter(a => !['2220', '2230', '6005', '6008', '6015', '6810', '6820', '6830'].includes(a.code))
      .map(a => (a.code === '2210' ? { ...a, name: 'CPF and statutory payable' } : a.code === '6000' ? { ...a, name: 'My wages' } : a));
    const up = chartUpgrade(old);
    expect(up.add.map(a => a.code)).toEqual(['2220', '2230', '6005', '6008', '6015', '6810', '6820', '6830']);
    expect(up.rename).toEqual([{ id: id('2210'), name: "Employee's CPF contribution payable" }]);
    expect(chartUpgrade(accounts)).toEqual({ add: [], rename: [] });
  });

  it('names payroll and tax accounts after the country', async () => {
    const { defaultAccountsFor, schemeLabel } = await import('../finance');
    const my = defaultAccountsFor('MY', 'legacy'), name = (code: string) => my.find(a => a.code === code)!.name;
    expect([name('2100'), name('2210'), name('2220'), name('6010')]).toEqual(['SST', "Employee's EPF, SOCSO & EIS contributions payable", "Employer's EPF, SOCSO & EIS contributions payable", "Employer's EPF, SOCSO & EIS contributions"]);
    expect(defaultAccountsFor('SG', 'legacy').find(a => a.code === '2210')!.name).toBe("Employee's CPF contribution payable");
    expect([schemeLabel('SG'), schemeLabel('DE')]).toEqual(['CPF', 'Statutory contributions']);
    // a company outside Singapore that got the Singapore names is renamed, its own names are left alone
    const rows = accounts.map(a => (a.code === '2220' ? { ...a, name: 'My own name' } : a));
    const up = chartUpgrade(rows, 'AE');
    expect(up.add).toEqual([]);
    expect(up.rename.map(r => r.name)).toEqual(['VAT', "Employee's pension (GPSSA) contributions payable", 'Other payroll deductions payable', "Employer's pension (GPSSA) contributions", 'Other employer payroll costs']);
    expect(chartUpgrade(accounts, 'SG')).toEqual({ add: [], rename: [] });
  });

  it('outside Singapore every statutory contribution counts as employee / employer contributions', () => {
    const split = payrollSplit([{ employee_id: 1, gross_pay: 5000,
      deductions_json: [{ componentCode: 'DEDUCTION_EPF', amount: 550 }, { componentCode: 'DEDUCTION_SOCSO', amount: 24.75 }],
      employer_json: [{ componentCode: 'COST_EPF_EMPLOYER', amount: 650 }, { componentCode: 'COST_SOCSO_EMPLOYER', amount: 86.65 }] }], new Set(), 'MY');
    expect(split).toEqual({ directorGross: 0, eeCpf: 574.75, erCpf: 736.65, sdl: 0 });
  });

  it('end-of-service gratuity is set aside, not owed each month', async () => {
    const { defaultAccountsFor } = await import('../finance');
    const ae = defaultAccountsFor('AE').map((a, i) => ({ ...a, id: i + 1, company_id: 1, archived: false, opening_balance: 0 }));
    const idOf = (sub: string) => ae.find(a => a.subtype === sub)!.id;
    const split = payrollSplit([{ employee_id: 1, gross_pay: 55000, deductions_json: [], employer_json: [{ componentCode: 'COST_EOSB_EMPLOYER', amount: 3206.5 }] }], new Set(), 'AE');
    expect(split.gratuity).toBe(3206.5);
    expect(split.erCpf).toBe(0);
    const run = { id: 1, period_year: 2026, period_month: 10, pay_date: '2026-10-31', status: 'finalised', total_gross: 55000, total_deductions: 0, total_employer: 3206.5, total_net: 55000, split };
    const lines = payrollLines(run as any, ae as any);
    const on = (sub: string) => lines.filter(l => l.account_id === idOf(sub)).reduce((t, l) => t + l.debit - l.credit, 0);
    expect([on('gratuity_expense'), on('gratuity_provision'), on('payroll_payable')]).toEqual([3206.5, -3206.5, -55000]);
    const due = payrollDue({ accounts: ae as any, payroll: [run as any] }, buildLedger({ ...input, accounts: ae, payroll: [run] } as any));
    expect(due[0].statDue).toBe(0);
    // Singapore companies don't get the gratuity accounts
    expect(defaultAccountsFor('SG').some(a => a.subtype === 'gratuity_provision')).toBe(false);
  });
});

describe('documents in another currency', () => {
  const usdBank = accounts.length + 1;
  const accs = [...accounts, { ...accounts.find(a => a.code === '1000')!, id: usdBank, code: '1001', name: 'USD bank', currency: 'USD' }] as Account[];
  const bal = (es: any[], code: string) => balances(accs, es).find(b => b.account.code === code)!.balance;
  const usdInvoice = doc({ id: 11, doc_type: 'invoice', number: 'INV-USD', status: 'paid', issue_date: '2026-06-01', currency: 'USD', fx_rate: 7.8,
    lines: [line('Licence', 1, 1000, 0)], total: 1000, amount_paid: 1000 });
  const base = { accounts: accs, docs: [usdInvoice], allocations: [{ payment_id: 1, document_id: 11, amount: 1000 }], payroll: [], journals: [], currency: 'HKD' };
  const balanced = (es: any[]) => es.every(e => Math.round(e.lines.reduce((t: number, l: any) => t + l.debit - l.credit, 0) * 100) === 0);

  it('is booked at its rate', () => {
    const es = buildLedger({ ...base, payments: [], allocations: [] } as any);
    expect(bal(es, '1100')).toBe(7800);
    expect(bal(es, '4000')).toBe(7800);
  });

  it('paid into the bank in that currency at a better rate: an exchange gain', () => {
    const es = buildLedger({ ...base, payments: [{ id: 1, direction: 'in', number: 'R1', contact_id: 1, payment_date: '2026-06-20', amount: 7900, account_id: usdBank, currency: 'USD', foreign_amount: 1000 }] } as any);
    expect(balanced(es)).toBe(true);
    expect(bal(es, '1100')).toBe(0);
    expect(bal(es, '4900')).toBe(100);
    expect(bal(es, '1001')).toBe(7900);
  });

  it('paid into the company-currency bank for less: an exchange loss', () => {
    const es = buildLedger({ ...base, payments: [{ id: 1, direction: 'in', number: 'R1', contact_id: 1, payment_date: '2026-06-20', amount: 7750, account_id: id('1000') }] } as any);
    expect(balanced(es)).toBe(true);
    expect(bal(es, '1100')).toBe(0);
    expect(bal(es, '4900')).toBe(-50);
  });

  it('the recommended chart books exchange gains to Other Income and losses to Foreign Exchange Losses', async () => {
    const { RECOMMENDED_ACCOUNTS } = await import('../finance');
    const rec = RECOMMENDED_ACCOUNTS.map((a, i) => ({ ...a, id: i + 1, company_id: 1, archived: false, opening_balance: 0 })) as Account[];
    const on = (es: any[], code: string) => balances(rec, es).find(b => b.account.code === code)!.balance;
    const pay = (amount: number) => [{ id: 1, direction: 'in', number: 'R1', contact_id: 1, payment_date: '2026-06-20', amount, account_id: rec.find(a => a.code === '1010')!.id }];
    const gain = buildLedger({ ...base, accounts: rec, payments: pay(7900) } as any);
    expect(on(gain, '4100')).toBe(100);                // a gain is Other Income
    const loss = buildLedger({ ...base, accounts: rec, payments: pay(7750) } as any);
    expect(on(loss, '6910')).toBe(50);                 // a loss is 6910 Foreign Exchange Losses
    expect(balanced(loss)).toBe(true);
  });

  it('a bill in another currency paid at a better rate is a gain; tax return in the company currency', () => {
    const bill = doc({ id: 12, doc_type: 'bill', number: 'B-USD', status: 'paid', issue_date: '2026-06-02', currency: 'USD', fx_rate: 7.8,
      lines: [line('Hosting', 1, 500, 0, id('6700'))], total: 500, amount_paid: 500 });
    const es = buildLedger({ ...base, docs: [bill], allocations: [{ payment_id: 2, document_id: 12, amount: 500 }],
      payments: [{ id: 2, direction: 'out', number: 'P1', contact_id: 2, payment_date: '2026-06-21', amount: 3850, account_id: usdBank, currency: 'USD', foreign_amount: 500 }] } as any);
    expect(balanced(es)).toBe(true);
    expect(bal(es, '2000')).toBe(0);
    expect(bal(es, '6700')).toBe(3900);
    expect(bal(es, '4900')).toBe(50);
    const taxed = doc({ ...usdInvoice, lines: [line('Licence', 1, 1000, 5)] });
    expect(gstReturn([taxed] as any, '2026-06-01', '2026-06-30').box6_output_tax).toBe(390);
  });
});

describe('a payment with a difference booked elsewhere', () => {
  const bill = doc({ id: 21, doc_type: 'bill', number: 'B-1', status: 'paid', issue_date: '2025-08-28', lines: [line('Report', 1, 6500, 0, id('6800'))], total: 6500, amount_paid: 6500 });
  const inv = doc({ id: 22, doc_type: 'invoice', number: 'I-1', status: 'paid', issue_date: '2025-08-28', lines: [line('Work', 1, 6500, 0)], total: 6500, amount_paid: 6500 });
  const bal = (es: any[], code: string) => balances(accounts, es).find(b => b.account.code === code)!.balance;
  const ok = (es: any[]) => es.every(e => Math.round(e.lines.reduce((t: number, l: any) => t + l.debit - l.credit, 0) * 100) === 0);
  const run = (docs: any[], payments: any[], allocations: any[]) => buildLedger({ accounts, docs, payments, allocations, payroll: [], journals: [] } as any);

  it('money out: the bill plus bank charges', () => {
    const es = run([bill], [{ id: 1, direction: 'out', number: 'P', contact_id: 2, payment_date: '2025-09-08', amount: 6835, account_id: id('1000'), charges: 335, charges_account_id: id('6900') }], [{ payment_id: 1, document_id: 21, amount: 6500 }]);
    expect(ok(es)).toBe(true);
    expect(bal(es, '2000')).toBe(0);
    expect(bal(es, '6900')).toBe(335);
    expect(bal(es, '1000')).toBe(-6835);
  });

  it('money out: the bill plus a prepayment', () => {
    const es = run([bill], [{ id: 1, direction: 'out', number: 'P', contact_id: 2, payment_date: '2025-09-08', amount: 6835, account_id: id('1000'), charges: 335, charges_account_id: id('1200') }], [{ payment_id: 1, document_id: 21, amount: 6500 }]);
    expect(bal(es, '1200')).toBe(335);
    expect(bal(es, '2000')).toBe(0);
  });

  it('money in: the invoice less what the bank kept', () => {
    const es = run([inv], [{ id: 1, direction: 'in', number: 'R', contact_id: 1, payment_date: '2025-09-08', amount: 6165, account_id: id('1000'), charges: 335, charges_account_id: id('6900') }], [{ payment_id: 1, document_id: 22, amount: 6500 }]);
    expect(ok(es)).toBe(true);
    expect(bal(es, '1100')).toBe(0);
    expect(bal(es, '6900')).toBe(335);
    expect(bal(es, '1000')).toBe(6165);
  });
});

describe('closing a bank account', () => {
  it('keeps its history where it was', () => {
    const closed = input.accounts.map(a => (a.code === '1000' ? { ...a, archived: true } : a));
    const other = [...closed, { ...closed.find(a => a.code === '1000')!, id: 999, code: '1001', name: 'New bank', archived: false, opening_balance: 0 }];
    const es = buildLedger({ ...input, accounts: other } as any);
    expect(balances(other, es).find(b => b.account.code === '1000')!.balance).toBe(10000 + 1000 - 50 - 10);
    expect(balances(other, es).find(b => b.account.code === '1001')!.balance).toBe(0);
  });
});

describe('a USD invoice paid short in the USD bank, the gap booked as bank charges', () => {
  it('clears the invoice; bank, charges and exchange difference add up', () => {
    const usdBank = accounts.length + 1;
    const accs = [...accounts, { ...accounts.find(a => a.code === '1000')!, id: usdBank, code: '1001', name: 'USD bank', currency: 'USD', opening_balance: 0 }] as Account[];
    const inv = doc({ id: 31, doc_type: 'invoice', number: 'K01', status: 'paid', issue_date: '2025-08-19', currency: 'USD', fx_rate: 7.8,
      lines: [line('Royalty', 1, 50000, 0)], total: 50000, amount_paid: 50000 });
    const rate = 7.85, got = 49949.67, gap = 50.33;
    const es = buildLedger({ accounts: accs, docs: [inv], payroll: [], journals: [],
      payments: [{ id: 1, direction: 'in', number: 'R', contact_id: 1, payment_date: '2025-08-22', amount: Math.round(got * rate * 100) / 100, account_id: usdBank,
        currency: 'USD', foreign_amount: got, charges: Math.round(gap * rate * 100) / 100, charges_account_id: id('6900') }],
      allocations: [{ payment_id: 1, document_id: 31, amount: 50000 }] } as any);
    const bal = (code: string) => balances(accs, es).find(b => b.account.code === code)!.balance;
    expect(es.every(e => Math.round(e.lines.reduce((t, l) => t + l.debit - l.credit, 0) * 100) === 0)).toBe(true);
    expect(bal('1100')).toBe(0);                                  // invoice fully cleared
    expect(bal('1001')).toBe(Math.round(got * rate * 100) / 100); // what arrived
    expect(bal('6900')).toBe(Math.round(gap * rate * 100) / 100); // bank charges
    expect(bal('4900')).toBe(Math.round(50000 * (rate - 7.8) * 100) / 100); // exchange gain on the whole invoice
  });
});

describe('one payment clearing the bills of two suppliers', () => {
  it('books each bill to its own supplier and the bank once', () => {
    const b = (docId: number, contact: number, total: number) => doc({ id: docId, doc_type: 'bill', number: `BX-${docId}`, status: 'approved', issue_date: '2026-06-01', contact_id: contact, total, amount_paid: total, lines: [line('Goods', 1, total, 0, id('6700'))] });
    const es = buildLedger({ ...input, docs: [b(41, 7, 100), b(42, 8, 60)], allocations: [{ payment_id: 91, document_id: 41, amount: 100 }, { payment_id: 91, document_id: 42, amount: 60 }],
      payments: [{ id: 91, direction: 'out', number: 'P9', contact_id: null, payment_date: '2026-06-20', amount: 160, account_id: id('1010') }] } as any);
    expect(es.every(e => Math.round(e.lines.reduce((t: number, l: any) => t + l.debit - l.credit, 0) * 100) === 0)).toBe(true);
    const pay = es.find(e => e.source === 'payment_out')!;
    expect(pay.lines.filter(l => l.account_id === id('2000')).map(l => [l.contact_id, l.debit])).toEqual([[7, 100], [8, 60]]);
    expect(pay.lines.filter(l => l.account_id === id('1010')).map(l => l.credit)).toEqual([160]);
  });
});

import { assetEntries } from '../ledger';
describe('fixed assets in the books', () => {
  const asset = {
    id: 1, company_id: 1, code: 'VEH-1', name: 'Delivery van', category: 'Vehicles', purchase_date: '2026-01-15', cost: 60000, residual_value: 6000, life_months: 60,
    start_month: '2026-02-01', asset_account_id: 1, expense_account_id: 2, accumulated_account_id: 3, status: 'active' as const, disposed_date: null, disposal_account_id: null, notes: null,
    book_purchase: true, deposit_account_id: 4, loan_amount: 48000, loan_term_months: 60, monthly_repayment: 1000, loan_start_month: '2026-02-01', loan_account_id: 5, interest_account_id: 6,
  };
  it('books the purchase, depreciation and loan interest, each entry balanced', () => {
    const es = assetEntries([asset], 4, '2026-04-30');
    expect(es.map(e => e.ref).sort()).toEqual(['DEP-2026-02', 'DEP-2026-03', 'DEP-2026-04', 'LOAN-2026-02', 'LOAN-2026-03', 'LOAN-2026-04', 'VEH-1']);
    for (const e of es) expect(Math.round(e.lines.reduce((t, l) => t + l.debit - l.credit, 0) * 100)).toBe(0);
    const purchase = es.find(e => e.ref === 'VEH-1')!;
    expect(purchase.lines.map(l => [l.account_id, l.debit, l.credit])).toEqual([[1, 60000, 0], [5, 0, 48000], [4, 0, 12000]]);
    expect(es.find(e => e.ref === 'DEP-2026-02')!.lines.map(l => [l.account_id, l.debit, l.credit])).toEqual([[2, 900, 0], [3, 0, 900]]);
  });
  it('a deposit paid through a bank is left for the bank statement: only the loan part is booked here', () => {
    const es = assetEntries([{ ...asset, deposit_account_id: null }], 4, '2026-01-31');
    const purchase = es.find(e => e.ref === 'VEH-1')!;
    expect(purchase.lines.map(l => [l.account_id, l.debit, l.credit])).toEqual([[1, 48000, 0], [5, 0, 48000]]);
  });
  it('a disposal writes off what is left', () => {
    const es = assetEntries([{ ...asset, book_purchase: false, loan_amount: 0, status: 'disposed' as const, disposed_date: '2026-04-10' }], 4, '2026-12-31');
    const gone = es.find(e => e.memo.startsWith('Disposal'))!;
    expect(Math.round(gone.lines.reduce((t, l) => t + l.debit - l.credit, 0) * 100)).toBe(0);
    expect(gone.lines.find(l => l.account_id === 3)!.debit).toBe(1800);     // Feb and Mar
    expect(gone.lines.find(l => l.account_id === 1)!.credit).toBe(60000);
  });
});
