import { Router } from 'express';
import { q, tx } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { requireAuth, requirePermission } from '../auth.js';
import { audit, assertClinic, requireOrg } from '../scope.js';
import { receiveBatch, wholeQty } from '../stock.js';

const router = Router();
router.use(requireAuth);

const DEFAULT_ACCOUNTS = [
  ['1000', 'Cash', 'asset'],
  ['1100', 'Patient receivables', 'asset'],
  ['2000', 'Vendor payables', 'liability'],
  ['2100', 'Salaries payable', 'liability'],
  ['4000', 'Patient income', 'income'],
  ['4100', 'Other income', 'income'],
  ['5000', 'Salary expense', 'expense'],
  ['5100', 'Supplies expense', 'expense'],
  ['5200', 'Rent expense', 'expense'],
  ['5300', 'Utilities expense', 'expense'],
  ['5400', 'Other expense', 'expense']
];

const ENTRY_SOURCES = [
  ['invoice', 'Invoice'],
  ['invoice_adjustment', 'Invoice adjustment'],
  ['invoice_payment', 'Invoice payment'],
  ['invoice_refund', 'Invoice refund'],
  ['invoice_void', 'Invoice cancellation'],
  ['vendor_bill', 'Vendor bill'],
  ['vendor_payment', 'Vendor payment'],
  ['payroll', 'Payroll'],
  ['income', 'Other income'],
  ['expense', 'Expense']
];

const SOURCE_LABELS = Object.fromEntries(ENTRY_SOURCES);

async function ensureAccounts(client, org) {
  const ids = {};
  for (const [code, name, kind] of DEFAULT_ACCOUNTS) {
    const inserted = await client.query(
      `INSERT INTO accounts (organization_id, code, name, kind) VALUES ($1,$2,$3,$4)
       ON CONFLICT (organization_id, code) DO UPDATE SET name = accounts.name
       RETURNING id`,
      [org, code, name, kind]
    );
    ids[code] = inserted.rows[0].id;
  }
  return ids;
}

async function postEntry(client, req, org, memo, source, lines, entryOn = null, ref = null) {
  const accounts = await ensureAccounts(client, org);
  const debit = lines.reduce((sum, line) => sum + Number(line.debit || 0), 0);
  const credit = lines.reduce((sum, line) => sum + Number(line.credit || 0), 0);
  if (Math.round(debit * 100) !== Math.round(credit * 100) || debit <= 0) {
    throw new HttpError(400, 'A journal entry has to balance.');
  }
  const entry = await client.query(
    `INSERT INTO journal_entries (organization_id, memo, source, entry_on, ref)
     VALUES ($1,$2,$3, COALESCE($4::date, (now() AT TIME ZONE 'Asia/Muscat')::date), $5)
     RETURNING id`,
    [org, memo, source, entryOn, ref]
  );
  for (const line of lines) {
    const accountId = accounts[line.code];
    if (!accountId) throw new HttpError(400, 'Unknown account.');
    await client.query(
      `INSERT INTO journal_lines (organization_id, entry_id, account_id, debit, credit) VALUES ($1,$2,$3,$4,$5)`,
      [org, entry.rows[0].id, accountId, Number(line.debit || 0), Number(line.credit || 0)]
    );
  }
  await audit(client, req, 'journal.posted', 'journal_entries', entry.rows[0].id, { source });
  return entry.rows[0].id;
}

export async function recognizeInvoice(client, req, org, invoice) {
  const amount = money2(invoice.total);
  if (amount <= 0) return null;
  return postEntry(client, req, org, `Invoice ${invoice.number}`, 'invoice', [
    { code: '1100', debit: amount },
    { code: '4000', credit: amount }
  ], null, `invoice:${invoice.id}`);
}

export async function adjustInvoice(client, req, org, invoice, previousTotal) {
  const before = money2(previousTotal);
  const after = money2(invoice.total);
  const amount = Math.round(Math.abs(after - before) * 100) / 100;
  if (amount <= 0) return null;
  const lines = after > before
    ? [{ code: '1100', debit: amount }, { code: '4000', credit: amount }]
    : [{ code: '4000', debit: amount }, { code: '1100', credit: amount }];
  return postEntry(client, req, org, `Adjusted invoice ${invoice.number}`, 'invoice_adjustment', lines);
}

export async function settleInvoice(client, req, org, number, payment) {
  const amount = money2(payment.amount, 'Amount');
  if (amount <= 0) return null;
  if (payment.kind === 'refund') {
    return postEntry(client, req, org, `Refund on ${number}`, 'invoice_refund', [
      { code: '1100', debit: amount },
      { code: '1000', credit: amount }
    ], null, `payment:${payment.id}`);
  }
  return postEntry(client, req, org, `Payment on ${number}`, 'invoice_payment', [
    { code: '1000', debit: amount },
    { code: '1100', credit: amount }
  ], null, `payment:${payment.id}`);
}

export async function voidInvoice(client, req, org, invoice) {
  const amount = money2(invoice.balance);
  if (amount <= 0) return null;
  return postEntry(client, req, org, `Cancelled ${invoice.number}`, 'invoice_void', [
    { code: '4000', debit: amount },
    { code: '1100', credit: amount }
  ], null, `void:${invoice.id}`);
}

function money2(value, label = 'Amount') {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, `${label} cannot be negative.`);
  return Math.round(amount * 100) / 100;
}

function muscatToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Muscat', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function periodBounds(kind) {
  const [year, month, day] = muscatToday().split('-').map(Number);
  const today = new Date(Date.UTC(year, month - 1, day));
  if (kind === 'weekly') {
    const start = new Date(today);
    start.setUTCDate(day - today.getUTCDay());
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
  }
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function scalePay(amount, kind) {
  if (kind === 'weekly') return money2(Number(amount) * 12 / 52);
  return money2(amount);
}

function overtimeRateFor(monthlyBase, storedRate) {
  if (Number(storedRate) > 0) return money2(storedRate);
  if (Number(monthlyBase) <= 0) return 0;
  return money2((Number(monthlyBase) / 173) * 1.5);
}

function linePay({ base, allowance, deduction, bonus, overtimeHours, overtimeRate }) {
  const overtime = money2(Number(overtimeHours) * Number(overtimeRate), 'Overtime');
  const net = Math.round((Number(base) + Number(allowance) + Number(bonus) + overtime - Number(deduction)) * 100) / 100;
  if (net < 0) throw new HttpError(400, 'Deductions cannot exceed pay for this period.');
  return { overtime, net };
}

router.get('/payroll', requirePermission('payroll.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const userId = req.query.userId || null;
  const departmentId = req.query.departmentId || null;
  const from = req.query.from || null;
  const to = req.query.to || null;
  const [staff, departments, runs, items, branding] = await Promise.all([
    q(req, `SELECT u.id, u.full_name, u.employment_status, r.name AS role_name, r.key AS role_key,
              c.name AS clinic_name, d.id AS department_id, d.name AS department_name,
              COALESCE(p.base_salary, 0)::float AS base_salary,
              COALESCE(p.allowance, 0)::float AS allowance,
              COALESCE(p.deduction, 0)::float AS deduction,
              COALESCE(p.overtime_rate, 0)::float AS overtime_rate
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN clinics c ON c.id = u.clinic_id
       LEFT JOIN employee_pay p ON p.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT dep.id, dep.name FROM user_departments ud
         JOIN departments dep ON dep.id = ud.department_id
         WHERE ud.user_id = u.id ORDER BY dep.name LIMIT 1
       ) d ON true
       WHERE u.organization_id = $1 AND r.key <> 'patient'
       ORDER BY u.full_name`, [org]),
    q(req, `SELECT id, name FROM departments WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT r.id, to_char(r.period_start, 'YYYY-MM-DD') AS period_start,
              to_char(r.period_end, 'YYYY-MM-DD') AS period_end, r.period_kind, r.status,
              r.total::float AS total, r.paid_at,
              j.id AS journal_id
       FROM payroll_runs r
       LEFT JOIN journal_entries j ON j.organization_id = r.organization_id AND j.source = 'payroll'
         AND j.memo = 'Payroll ' || to_char(r.period_start, 'YYYY-MM-DD') || ' to ' || to_char(r.period_end, 'YYYY-MM-DD')
       WHERE r.organization_id = $1
         AND ($2::date IS NULL OR r.period_end >= $2::date)
         AND ($3::date IS NULL OR r.period_start <= $3::date)
         AND (
           $4::uuid IS NULL AND $5::uuid IS NULL
           OR EXISTS (
             SELECT 1 FROM payroll_items i
             LEFT JOIN LATERAL (
               SELECT dep.id FROM user_departments ud
               JOIN departments dep ON dep.id = ud.department_id
               WHERE ud.user_id = i.user_id ORDER BY dep.name LIMIT 1
             ) dep ON true
             WHERE i.run_id = r.id
               AND ($4::uuid IS NULL OR i.user_id = $4::uuid)
               AND ($5::uuid IS NULL OR dep.id = $5::uuid)
           )
         )
       ORDER BY r.period_start DESC, r.created_at DESC`, [org, from, to, userId, departmentId]),
    q(req, `SELECT i.id, i.run_id, i.user_id, u.full_name, COALESCE(u.job_title, r.name) AS position,
              r.name AS role_name, r.key AS role_key,
              c.name AS clinic_name, c.address AS clinic_address, c.city AS clinic_city, c.phone AS clinic_phone,
              dep.id AS department_id, dep.name AS department_name,
              i.base_salary::float AS base_salary, i.allowance::float AS allowance, i.bonus::float AS bonus,
              i.deduction::float AS deduction, i.overtime_hours::float AS overtime_hours,
              i.overtime_rate::float AS overtime_rate, i.overtime_amount::float AS overtime_amount,
              i.net::float AS net
       FROM payroll_items i
       JOIN users u ON u.id = i.user_id
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN clinics c ON c.id = u.clinic_id
       LEFT JOIN LATERAL (
         SELECT d.id, d.name FROM user_departments ud
         JOIN departments d ON d.id = ud.department_id
         WHERE ud.user_id = i.user_id ORDER BY d.name LIMIT 1
       ) dep ON true
       WHERE i.organization_id = $1
         AND ($2::uuid IS NULL OR i.user_id = $2::uuid)
         AND ($3::uuid IS NULL OR dep.id = $3::uuid)
       ORDER BY u.full_name`, [org, userId, departmentId]),
    q(req, `SELECT name, legal_name, logo_url, address, city, phone, email FROM organizations WHERE id = $1`, [org])
  ]);
  const grouped = new Map(runs.rows.map((run) => [run.id, []]));
  for (const item of items.rows) {
    if (grouped.has(item.run_id)) grouped.get(item.run_id).push(item);
  }
  const history = runs.rows.map((run) => ({ ...run, items: grouped.get(run.id) || [] }));
  const flat = history.flatMap((run) => run.items);
  const byDepartment = {};
  for (const item of flat) {
    const name = item.department_name || 'No department';
    if (!byDepartment[name]) byDepartment[name] = { department: name, employees: 0, net: 0 };
    byDepartment[name].employees += 1;
    byDepartment[name].net = Math.round((byDepartment[name].net + Number(item.net)) * 100) / 100;
  }
  const sum = (key) => Math.round(flat.reduce((total, item) => total + Number(item[key] || 0), 0) * 100) / 100;
  res.json({
    staff: staff.rows,
    departments: departments.rows,
    branding: branding.rows[0] || null,
    runs: history,
    summary: {
      employees: new Set(flat.map((item) => item.user_id)).size,
      runs: history.length,
      base: sum('base_salary'),
      allowance: sum('allowance'),
      bonus: sum('bonus'),
      overtime: sum('overtime_amount'),
      deduction: sum('deduction'),
      net: sum('net'),
      byDepartment: Object.values(byDepartment)
    }
  });
}));

router.put('/payroll/salaries/:userId', requirePermission('payroll.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const base = money2(req.body?.baseSalary, 'Base salary');
  const allowance = money2(req.body?.allowance, 'Allowance');
  const deduction = money2(req.body?.deduction, 'Deduction');
  const overtimeRate = money2(req.body?.overtimeRate, 'Overtime rate');
  const { rows } = await q(
    req,
    `INSERT INTO employee_pay (user_id, organization_id, base_salary, allowance, deduction, overtime_rate)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id) DO UPDATE SET base_salary = EXCLUDED.base_salary, allowance = EXCLUDED.allowance,
       deduction = EXCLUDED.deduction, overtime_rate = EXCLUDED.overtime_rate
     RETURNING *`,
    [req.params.userId, org, base, allowance, deduction, overtimeRate]
  );
  res.json({ pay: rows[0] });
}));

router.post('/payroll/runs', requirePermission('payroll.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const kind = req.body?.periodKind === 'weekly' ? 'weekly' : 'monthly';
  const bounds = periodBounds(kind);
  const start = req.body?.periodStart || bounds.start;
  const end = req.body?.periodEnd || bounds.end;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    throw new HttpError(400, 'Choose a valid pay period.');
  }
  const saved = await tx(req, async (client) => {
    const clash = await client.query(
      `SELECT id FROM payroll_runs
       WHERE organization_id = $1 AND status IN ('draft', 'paid')
         AND period_start <= $3::date AND period_end >= $2::date`,
      [org, start, end]
    );
    if (clash.rowCount) throw new HttpError(400, 'A payroll run already covers those dates.');
    const people = await client.query(
      `SELECT u.id, p.base_salary, p.allowance, p.deduction, p.overtime_rate
       FROM employee_pay p
       JOIN users u ON u.id = p.user_id
       JOIN roles r ON r.id = u.role_id
       WHERE p.organization_id = $1 AND r.key <> 'patient'
         AND COALESCE(u.employment_status, 'active') = 'active'
         AND p.base_salary + p.allowance > 0`,
      [org]
    );
    if (!people.rowCount) throw new HttpError(400, 'Set at least one salary before running payroll.');
    const run = await client.query(
      `INSERT INTO payroll_runs (organization_id, period_start, period_end, period_kind, status, total)
       VALUES ($1,$2,$3,$4,'draft',0) RETURNING id`,
      [org, start, end, kind]
    );
    let total = 0;
    for (const person of people.rows) {
      const base = scalePay(person.base_salary, kind);
      const allowance = scalePay(person.allowance, kind);
      const deduction = scalePay(person.deduction, kind);
      const rate = overtimeRateFor(person.base_salary, person.overtime_rate);
      const priced = linePay({ base, allowance, deduction, bonus: 0, overtimeHours: 0, overtimeRate: rate });
      total += priced.net;
      await client.query(
        `INSERT INTO payroll_items (
           organization_id, run_id, user_id, base_salary, allowance, deduction, bonus,
           overtime_hours, overtime_rate, overtime_amount, net
         ) VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8,$9)`,
        [org, run.rows[0].id, person.id, base, allowance, deduction, rate, priced.overtime, priced.net]
      );
    }
    total = Math.round(total * 100) / 100;
    await client.query(`UPDATE payroll_runs SET total = $2 WHERE id = $1`, [run.rows[0].id, total]);
    await audit(client, req, 'payroll.prepared', 'payroll_runs', run.rows[0].id, { start, end, kind });
    return { id: run.rows[0].id, total, status: 'draft', period_start: start, period_end: end, period_kind: kind };
  });
  res.status(201).json({ run: saved });
}));

router.patch('/payroll/items/:id', requirePermission('payroll.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const bonus = money2(req.body?.bonus, 'Bonus');
  const deduction = money2(req.body?.deduction, 'Deduction');
  const overtimeHours = money2(req.body?.overtimeHours, 'Overtime hours');
  const overtimeRate = money2(req.body?.overtimeRate, 'Overtime rate');
  const item = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT i.*, r.status FROM payroll_items i
       JOIN payroll_runs r ON r.id = i.run_id
       WHERE i.organization_id = $1 AND i.id = $2`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Payroll line not found.');
    if (current.rows[0].status !== 'draft') {
      throw new HttpError(400, 'This payroll is already paid and posted to the ledger.');
    }
    const priced = linePay({
      base: current.rows[0].base_salary,
      allowance: current.rows[0].allowance,
      deduction,
      bonus,
      overtimeHours,
      overtimeRate
    });
    const updated = await client.query(
      `UPDATE payroll_items
       SET bonus = $3, deduction = $4, overtime_hours = $5, overtime_rate = $6, overtime_amount = $7, net = $8
       WHERE id = $2 AND organization_id = $1
       RETURNING id, run_id, net`,
      [org, req.params.id, bonus, deduction, overtimeHours, overtimeRate, priced.overtime, priced.net]
    );
    await client.query(
      `UPDATE payroll_runs SET total = (
         SELECT COALESCE(SUM(net), 0) FROM payroll_items WHERE run_id = $2
       ) WHERE organization_id = $1 AND id = $2`,
      [org, updated.rows[0].run_id]
    );
    await audit(client, req, 'payroll.item_updated', 'payroll_items', req.params.id);
    return updated.rows[0];
  });
  res.json({ item });
}));

router.post('/payroll/runs/:id/pay', requirePermission('payroll.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const saved = await tx(req, async (client) => {
    const run = await client.query(
      `SELECT id, status, total, to_char(period_start, 'YYYY-MM-DD') AS period_start,
              to_char(period_end, 'YYYY-MM-DD') AS period_end
       FROM payroll_runs WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    if (!run.rowCount) throw new HttpError(404, 'Payroll run not found.');
    if (run.rows[0].status === 'paid') throw new HttpError(400, 'This payroll is already paid.');
    const totals = await client.query(`SELECT COALESCE(SUM(net), 0)::float AS total FROM payroll_items WHERE run_id = $1`, [req.params.id]);
    const total = Math.round(Number(totals.rows[0].total) * 100) / 100;
    if (total <= 0) throw new HttpError(400, 'This payroll has nothing to pay.');
    const memo = `Payroll ${run.rows[0].period_start} to ${run.rows[0].period_end}`;
    const journalId = await postEntry(client, req, org, memo, 'payroll', [
      { code: '5000', debit: total },
      { code: '1000', credit: total }
    ]);
    await client.query(
      `UPDATE payroll_runs SET status = 'paid', total = $3, paid_at = now() WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id, total]
    );
    await audit(client, req, 'payroll.paid', 'payroll_runs', req.params.id, { total, journalId });
    return { id: req.params.id, total, status: 'paid', journalId };
  });
  res.json({ run: saved });
}));

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function daySpan(start, end) {
  if (!start || !end) return null;
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000);
}

router.get('/vendor-bills', requirePermission('accounting.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const supplierId = req.query.supplierId || null;
  const status = req.query.status || null;
  const from = req.query.from || null;
  const to = req.query.to || null;
  const [bills, suppliers, medicines] = await Promise.all([
    q(req, `SELECT b.id, b.supplier_id, b.number, b.amount::float AS amount, b.tax::float AS tax, b.tax_rate::float AS tax_rate, b.status, b.notes,
              to_char(b.issued_on, 'YYYY-MM-DD') AS issued_on,
              to_char(b.due_on, 'YYYY-MM-DD') AS due_on,
              s.name AS supplier_name,
              CASE
                WHEN b.status IN ('open', 'partial') AND b.due_on < (now() AT TIME ZONE 'Asia/Muscat')::date THEN 'overdue'
                WHEN b.status = 'open' THEN 'pending'
                ELSE b.status
              END AS display_status,
              COALESCE((SELECT SUM(amount) FROM vendor_payments p WHERE p.bill_id = b.id), 0)::float AS paid,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'description', COALESCE(m.name, l.description),
                  'medicineId', l.medicine_id,
                  'quantity', l.quantity,
                  'unitCost', l.unit_cost::float,
                  'batchNo', l.batch_no,
                  'expiryOn', to_char(l.expiry_on, 'YYYY-MM-DD')
                ) ORDER BY l.id)
                FROM vendor_bill_lines l
                LEFT JOIN medicines m ON m.id = l.medicine_id
                WHERE l.bill_id = b.id
              ), '[]'::json) AS lines,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', p.id, 'amount', p.amount::float, 'paidOn', to_char(p.paid_on, 'YYYY-MM-DD'),
                  'method', p.method, 'note', p.note
                ) ORDER BY p.paid_on, p.id)
                FROM vendor_payments p WHERE p.bill_id = b.id
              ), '[]'::json) AS payments
       FROM vendor_bills b
       LEFT JOIN suppliers s ON s.id = b.supplier_id
       WHERE b.organization_id = $1
         AND ($2::uuid IS NULL OR b.supplier_id = $2::uuid)
         AND ($3::date IS NULL OR b.issued_on >= $3::date)
         AND ($4::date IS NULL OR b.issued_on <= $4::date)
         AND (
           $5::text IS NULL
           OR ($5 = 'paid' AND b.status = 'paid')
           OR ($5 = 'pending' AND b.status = 'open' AND (b.due_on IS NULL OR b.due_on >= (now() AT TIME ZONE 'Asia/Muscat')::date))
           OR ($5 = 'partial' AND b.status = 'partial' AND (b.due_on IS NULL OR b.due_on >= (now() AT TIME ZONE 'Asia/Muscat')::date))
           OR ($5 = 'overdue' AND b.status IN ('open', 'partial') AND b.due_on < (now() AT TIME ZONE 'Asia/Muscat')::date)
         )
       ORDER BY b.issued_on DESC, b.created_at DESC`, [org, supplierId, from, to, status]),
    q(req, `SELECT id, name, phone, email, address, contact_name, tax_number FROM suppliers WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT id, name, unit FROM medicines WHERE organization_id = $1 AND active = true ORDER BY name`, [org])
  ]);
  const rows = bills.rows.map((bill) => ({
    ...bill,
    balance: round2(Number(bill.amount) - Number(bill.paid))
  }));
  const payments = rows.flatMap((bill) => bill.payments.map((payment) => ({
    ...payment,
    billId: bill.id,
    number: bill.number,
    supplierName: bill.supplier_name
  })));
  const byVendor = new Map();
  for (const bill of rows) {
    const key = bill.supplier_id || 'none';
    if (!byVendor.has(key)) {
      byVendor.set(key, {
        id: bill.supplier_id,
        name: bill.supplier_name || 'No vendor',
        bills: 0,
        billed: 0,
        paid: 0,
        outstanding: 0,
        overdue: 0,
        onTime: 0,
        late: 0,
        payDays: []
      });
    }
    const row = byVendor.get(key);
    row.bills += 1;
    row.billed = round2(row.billed + Number(bill.amount));
    row.paid = round2(row.paid + Number(bill.paid));
    row.outstanding = round2(row.outstanding + Number(bill.balance));
    if (bill.display_status === 'overdue') row.overdue = round2(row.overdue + Number(bill.balance));
    const lastPaid = bill.payments.at(-1)?.paidOn;
    if (bill.due_on && bill.status === 'paid' && lastPaid) {
      if (lastPaid <= bill.due_on) row.onTime += 1;
      else row.late += 1;
      const span = daySpan(bill.issued_on, lastPaid);
      if (span != null) row.payDays.push(span);
    } else if (bill.display_status === 'overdue') {
      row.late += 1;
    }
  }
  const vendors = [...byVendor.values()].map((row) => {
    const scored = row.onTime + row.late;
    const days = row.payDays.length ? Math.round(row.payDays.reduce((sum, value) => sum + value, 0) / row.payDays.length) : null;
    return {
      id: row.id,
      name: row.name,
      bills: row.bills,
      billed: row.billed,
      paid: row.paid,
      outstanding: row.outstanding,
      overdue: row.overdue,
      onTimeRate: scored ? Math.round((row.onTime / scored) * 100) : null,
      averageDaysToPay: days
    };
  });
  const sum = (key) => round2(rows.reduce((total, bill) => total + Number(bill[key] || 0), 0));
  res.json({
    bills: rows,
    suppliers: suppliers.rows,
    medicines: medicines.rows,
    payments,
    report: {
      bills: rows.length,
      billed: sum('amount'),
      paid: sum('paid'),
      outstanding: sum('balance'),
      overdue: round2(rows.filter((bill) => bill.display_status === 'overdue').reduce((total, bill) => total + Number(bill.balance), 0)),
      vendors
    }
  });
}));

router.post('/vendor-bills', requirePermission('accounting.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const number = String(req.body?.number || '').trim();
  if (!number) throw new HttpError(400, 'A bill needs a number.');
  if (!req.body?.supplierId) throw new HttpError(400, 'Choose a vendor.');
  const issuedOn = req.body?.issuedOn || null;
  const dueOn = req.body?.dueOn || null;
  if (issuedOn && !/^\d{4}-\d{2}-\d{2}$/.test(issuedOn)) throw new HttpError(400, 'Choose a valid issue date.');
  if (dueOn && !/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) throw new HttpError(400, 'Choose a valid due date.');
  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  const items = [];
  for (const item of rawItems) {
    const description = String(item?.description || '').trim();
    if (!item?.medicineId && !description) continue;
    const quantity = wholeQty(item.quantity, 'Quantity');
    const cost = round2(item.unitCost);
    if (quantity <= 0 || cost < 0) throw new HttpError(400, 'Each line needs a quantity and a cost.');
    if (item.medicineId) {
      const batchNo = String(item.batchNo || '').trim();
      if (!batchNo || !/^\d{4}-\d{2}-\d{2}$/.test(item.expiryOn || '')) {
        throw new HttpError(400, 'A stock line needs a batch number and an expiry date.');
      }
      items.push({ medicineId: item.medicineId, description, quantity, cost, batchNo, expiryOn: item.expiryOn });
    } else {
      items.push({ medicineId: null, description, quantity, cost, batchNo: null, expiryOn: null });
    }
  }
  if (!items.length) throw new HttpError(400, 'Add at least one bill item.');
  if (items.some((item) => item.medicineId)) {
    if (!req.clinicId) throw new HttpError(400, 'Choose a clinic before receiving stock on a bill.');
    assertClinic(req, req.clinicId);
  }
  const net = round2(items.reduce((total, item) => total + item.quantity * item.cost, 0));
  if (net <= 0) throw new HttpError(400, 'A bill needs an amount.');
  const suppliedRate = req.body?.taxRate;
  const taxRate = Math.min(Math.max(Number(suppliedRate || 0), 0), 100);
  const tax = round2(net * taxRate / 100);
  const amount = round2(net + tax);
  const saved = await tx(req, async (client) => {
    const bill = await client.query(
      `INSERT INTO vendor_bills (organization_id, supplier_id, number, amount, tax, tax_rate, issued_on, due_on, notes)
       VALUES ($1,$2,$3,$4,$5,$6, COALESCE($7::date, (now() AT TIME ZONE 'Asia/Muscat')::date), $8, $9) RETURNING id, number, amount, tax`,
      [org, req.body.supplierId, number, amount, tax, taxRate, issuedOn, dueOn, req.body.notes || null]
    );
    for (const item of items) {
      await client.query(
        `INSERT INTO vendor_bill_lines (organization_id, bill_id, medicine_id, description, quantity, unit_cost, batch_no, expiry_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [org, bill.rows[0].id, item.medicineId, item.description || null, item.quantity, item.cost, item.batchNo, item.expiryOn]
      );
      if (item.medicineId) {
        await receiveBatch(client, {
          org,
          clinicId: req.clinicId,
          medicineId: item.medicineId,
          supplierId: req.body.supplierId,
          batchNo: item.batchNo,
          expiryOn: item.expiryOn,
          quantity: item.quantity,
          costPrice: item.cost,
          reason: `Vendor bill ${number}`,
          userId: req.user.id
        });
      }
    }
    await postEntry(client, req, org, `Vendor bill ${number}`, 'vendor_bill', [
      { code: '5100', debit: amount },
      { code: '2000', credit: amount }
    ]);
    await audit(client, req, 'vendor_bill.recorded', 'vendor_bills', bill.rows[0].id, { lines: items.length });
    return { ...bill.rows[0], amount };
  });
  res.status(201).json({ bill: saved });
}));

router.post('/vendor-bills/:id/pay', requirePermission('accounting.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const paidOn = req.body?.paidOn || null;
  if (paidOn && !/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) throw new HttpError(400, 'Choose a valid payment date.');
  const note = String(req.body?.note || '').trim() || null;
  const method = String(req.body?.method || 'cash').trim() || 'cash';
  const saved = await tx(req, async (client) => {
    const bill = await client.query(
      `SELECT b.*, COALESCE((SELECT SUM(amount) FROM vendor_payments p WHERE p.bill_id = b.id), 0)::float AS paid
       FROM vendor_bills b WHERE b.organization_id = $1 AND b.id = $2 FOR UPDATE`,
      [org, req.params.id]
    );
    if (!bill.rowCount) throw new HttpError(404, 'Bill not found.');
    if (bill.rows[0].status === 'paid') throw new HttpError(400, 'That bill is already paid.');
    const balance = round2(Number(bill.rows[0].amount) - Number(bill.rows[0].paid));
    const amount = req.body?.amount == null || req.body.amount === '' ? balance : round2(req.body.amount);
    if (amount <= 0) throw new HttpError(400, 'Enter a payment amount.');
    if (amount > balance) throw new HttpError(400, 'That payment is larger than the balance.');
    await client.query(
      `INSERT INTO vendor_payments (organization_id, bill_id, amount, paid_on, method, note)
       VALUES ($1,$2,$3, COALESCE($4::date, (now() AT TIME ZONE 'Asia/Muscat')::date), $5, $6)`,
      [org, req.params.id, amount, paidOn, method, note]
    );
    const nextStatus = round2(balance - amount) <= 0 ? 'paid' : 'partial';
    await client.query(`UPDATE vendor_bills SET status = $2 WHERE id = $1`, [req.params.id, nextStatus]);
    await postEntry(client, req, org, `Paid vendor bill ${bill.rows[0].number}`, 'vendor_payment', [
      { code: '2000', debit: amount },
      { code: '1000', credit: amount }
    ]);
    await audit(client, req, 'vendor_bill.paid', 'vendor_bills', req.params.id, { amount, status: nextStatus });
    return { id: req.params.id, amount, status: nextStatus, balance: round2(balance - amount) };
  });
  res.json({ payment: saved });
}));

function validDay(value) {
  const day = String(value || '');
  if (!day) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Use a valid date.');
  return day;
}

function signedBalance(kind, debit, credit) {
  const amount = kind === 'asset' || kind === 'expense' ? Number(debit) - Number(credit) : Number(credit) - Number(debit);
  return Math.round(amount * 100) / 100;
}

router.get('/accounting', requirePermission('accounting.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const from = validDay(req.query.from);
  const to = validDay(req.query.to);
  if (from && to && from > to) throw new HttpError(400, 'The start date is after the end date.');
  const source = SOURCE_LABELS[req.query.source] ? req.query.source : '';
  await tx(req, async (client) => { await ensureAccounts(client, org); });
  const fromDay = from || null;
  const toDay = to || null;
  const [accounts, statement, cashMoves, opening, entries] = await Promise.all([
    q(req, `SELECT a.code, a.name, a.kind,
              COALESCE(SUM(l.debit), 0)::float AS debit,
              COALESCE(SUM(l.credit), 0)::float AS credit
       FROM accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
       WHERE a.organization_id = $1
       GROUP BY a.id
       ORDER BY a.code`, [org]),
    q(req, `SELECT a.code, a.name, a.kind,
              COALESCE(SUM(l.debit) FILTER (
                WHERE ($2::date IS NULL OR e.entry_on >= $2::date) AND ($3::date IS NULL OR e.entry_on <= $3::date)
              ), 0)::float AS debit,
              COALESCE(SUM(l.credit) FILTER (
                WHERE ($2::date IS NULL OR e.entry_on >= $2::date) AND ($3::date IS NULL OR e.entry_on <= $3::date)
              ), 0)::float AS credit
       FROM accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
       LEFT JOIN journal_entries e ON e.id = l.entry_id
       WHERE a.organization_id = $1 AND a.kind IN ('income', 'expense')
       GROUP BY a.id
       ORDER BY a.code`, [org, fromDay, toDay]),
    q(req, `SELECT e.source,
              COALESCE(SUM(l.debit), 0)::float AS inflow,
              COALESCE(SUM(l.credit), 0)::float AS outflow
       FROM journal_lines l
       JOIN accounts a ON a.id = l.account_id AND a.organization_id = l.organization_id AND a.code = '1000'
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.organization_id = $1
         AND ($2::date IS NULL OR e.entry_on >= $2::date)
         AND ($3::date IS NULL OR e.entry_on <= $3::date)
       GROUP BY e.source
       ORDER BY e.source`, [org, fromDay, toDay]),
    q(req, `SELECT COALESCE(SUM(l.debit - l.credit), 0)::float AS opening
       FROM journal_lines l
       JOIN accounts a ON a.id = l.account_id AND a.organization_id = l.organization_id AND a.code = '1000'
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.organization_id = $1 AND $2::date IS NOT NULL AND e.entry_on < $2::date`, [org, fromDay]),
    q(req, `SELECT e.id, to_char(e.entry_on, 'YYYY-MM-DD') AS entry_on, e.created_at, e.memo, e.source,
              COALESCE(SUM(l.debit), 0)::float AS amount,
              json_agg(json_build_object(
                'code', a.code, 'name', a.name, 'debit', l.debit::float, 'credit', l.credit::float
              ) ORDER BY a.code) AS lines
       FROM journal_entries e
       JOIN journal_lines l ON l.entry_id = e.id
       JOIN accounts a ON a.id = l.account_id
       WHERE e.organization_id = $1
         AND ($2::date IS NULL OR e.entry_on >= $2::date)
         AND ($3::date IS NULL OR e.entry_on <= $3::date)
         AND ($4::text IS NULL OR e.source = $4)
       GROUP BY e.id
       ORDER BY e.created_at DESC
       LIMIT 200`, [org, fromDay, toDay, source || null])
  ]);
  const balances = accounts.rows.map((account) => ({
    ...account,
    balance: signedBalance(account.kind, account.debit, account.credit)
  }));
  const income = statement.rows
    .filter((row) => row.kind === 'income')
    .map((row) => ({ code: row.code, name: row.name, amount: signedBalance('income', row.debit, row.credit) }))
    .filter((row) => row.amount !== 0);
  const expenses = statement.rows
    .filter((row) => row.kind === 'expense')
    .map((row) => ({ code: row.code, name: row.name, amount: signedBalance('expense', row.debit, row.credit) }))
    .filter((row) => row.amount !== 0);
  const totalIncome = Math.round(income.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
  const totalExpense = Math.round(expenses.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
  const inflows = cashMoves.rows
    .filter((row) => row.inflow > 0)
    .map((row) => ({ source: row.source, label: SOURCE_LABELS[row.source] || row.source, amount: Math.round(row.inflow * 100) / 100 }));
  const outflows = cashMoves.rows
    .filter((row) => row.outflow > 0)
    .map((row) => ({ source: row.source, label: SOURCE_LABELS[row.source] || row.source, amount: Math.round(row.outflow * 100) / 100 }));
  const totalIn = Math.round(inflows.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
  const totalOut = Math.round(outflows.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
  const openingCash = from ? Math.round(Number(opening.rows[0].opening) * 100) / 100 : 0;
  res.json({
    accounts: balances,
    types: ENTRY_SOURCES.map(([key, label]) => ({ key, label })),
    entries: entries.rows.map((entry) => ({ ...entry, label: SOURCE_LABELS[entry.source] || entry.source })),
    profitAndLoss: {
      from: from || null,
      to: to || null,
      income,
      expenses,
      totalIncome,
      totalExpense,
      net: Math.round((totalIncome - totalExpense) * 100) / 100
    },
    cashFlow: {
      from: from || null,
      to: to || null,
      opening: openingCash,
      inflows,
      outflows,
      totalIn,
      totalOut,
      net: Math.round((totalIn - totalOut) * 100) / 100,
      closing: Math.round((openingCash + totalIn - totalOut) * 100) / 100
    }
  });
}));

router.post('/accounting/entries', requirePermission('accounting.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const direction = req.body?.direction === 'expense' || req.body?.direction === 'income' ? req.body.direction : '';
  if (!direction) throw new HttpError(400, 'Choose income or expense.');
  const amount = money2(req.body?.amount, 'Amount');
  if (amount <= 0) throw new HttpError(400, 'Enter an amount.');
  const memo = String(req.body?.memo || '').trim();
  if (memo.length < 3) throw new HttpError(400, 'Describe the transaction.');
  const entryOn = validDay(req.body?.entryOn);
  const code = String(req.body?.accountCode || '');
  const id = await tx(req, async (client) => {
    await ensureAccounts(client, org);
    const account = await client.query(`SELECT kind FROM accounts WHERE organization_id = $1 AND code = $2`, [org, code]);
    if (!account.rowCount || account.rows[0].kind !== direction) throw new HttpError(400, 'Choose a category for that transaction.');
    const lines = direction === 'income'
      ? [{ code: '1000', debit: amount }, { code, credit: amount }]
      : [{ code, debit: amount }, { code: '1000', credit: amount }];
    return postEntry(client, req, org, memo, direction, lines, entryOn || null);
  });
  res.status(201).json({ id });
}));

export default router;
