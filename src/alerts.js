import { adminQuery, q } from './db.js';

const DEFAULT_PREFERENCES = {
  low_stock: true,
  appointments: true,
  invoices: true,
  vendor_payments: true,
  payroll: true,
  system_events: true
};

const TRIGGER_PREF = {
  'stock.low': 'low_stock',
  'appointments.upcoming': 'appointments',
  'invoices.pending': 'invoices',
  'vendors.due': 'vendor_payments',
  'payroll.due': 'payroll'
};

export function preferenceFor(triggerKey) {
  if (!triggerKey || triggerKey.startsWith('system.')) return 'system_events';
  return TRIGGER_PREF[triggerKey] || null;
}

export function allowsTrigger(preferences, triggerKey) {
  const key = preferenceFor(triggerKey);
  if (!key) return true;
  return preferences[key] !== false;
}

function omr(value) {
  return `OMR ${Number(value || 0).toFixed(3)}`;
}

async function upsertAlert(req, org, triggerKey, title, body, active) {
  if (!active) {
    await q(
      req,
      `UPDATE notifications SET read_at = COALESCE(read_at, now()), status = 'read'
       WHERE organization_id = $1 AND trigger_key = $2 AND channel = 'in_app' AND user_id IS NULL AND read_at IS NULL`,
      [org, triggerKey]
    );
    return;
  }
  const updated = await q(
    req,
    `UPDATE notifications SET title = $3, body = $4
     WHERE id = (
       SELECT id FROM notifications
       WHERE organization_id = $1 AND trigger_key = $2 AND channel = 'in_app' AND user_id IS NULL AND read_at IS NULL
       ORDER BY created_at DESC LIMIT 1
     )
     RETURNING id`,
    [org, triggerKey, title, body]
  );
  if (updated.rowCount) return;
  const recent = await q(
    req,
    `SELECT body FROM notifications
     WHERE organization_id = $1 AND trigger_key = $2 AND channel = 'in_app' AND user_id IS NULL
       AND read_at > now() - interval '12 hours'
     ORDER BY read_at DESC LIMIT 1`,
    [org, triggerKey]
  );
  if (recent.rows[0]?.body === body) return;
  try {
    await q(
      req,
      `INSERT INTO notifications (organization_id, channel, title, body, status, trigger_key)
       VALUES ($1, 'in_app', $2, $3, 'sent', $4)`,
      [org, title, body, triggerKey]
    );
  } catch (error) {
    if (error.code !== '23505') throw error;
  }
}

export async function syncAlerts(req) {
  if (!req.user?.organizationId || req.user.roleKey === 'patient') return;
  const org = req.user.organizationId;
  const clinic = req.clinicId || null;
  const [stock, visits, invoices, vendors, payroll] = await Promise.all([
    q(req, `SELECT m.name, COALESCE(SUM(b.quantity), 0)::int AS on_hand
            FROM medicines m
            LEFT JOIN stock_batches b ON b.medicine_id = m.id AND b.organization_id = m.organization_id
              AND ($2::uuid IS NULL OR b.clinic_id = $2)
            WHERE m.organization_id = $1 AND m.active
            GROUP BY m.id, m.name, m.reorder_level
            HAVING COALESCE(SUM(b.quantity), 0) <= m.reorder_level
            ORDER BY m.name`, [org, clinic]),
    q(req, `SELECT count(*)::int AS n
            FROM appointments
            WHERE organization_id = $1
              AND ($2::uuid IS NULL OR clinic_id = $2)
              AND status IN ('scheduled', 'confirmed', 'checked_in')
              AND (starts_at AT TIME ZONE 'Asia/Muscat')::date BETWEEN (now() AT TIME ZONE 'Asia/Muscat')::date
                  AND (now() AT TIME ZONE 'Asia/Muscat')::date + 1`, [org, clinic]),
    q(req, `SELECT count(*)::int AS n, COALESCE(SUM(balance), 0)::float AS balance
            FROM invoices
            WHERE organization_id = $1 AND status IN ('open', 'partial')
              AND ($2::uuid IS NULL OR clinic_id = $2)`, [org, clinic]),
    q(req, `SELECT count(*)::int AS n,
                   COALESCE(SUM(b.amount - COALESCE((SELECT SUM(amount) FROM vendor_payments p WHERE p.bill_id = b.id), 0)), 0)::float AS balance
            FROM vendor_bills b
            WHERE b.organization_id = $1 AND b.status IN ('open', 'partial')
              AND b.due_on IS NOT NULL
              AND b.due_on <= (now() AT TIME ZONE 'Asia/Muscat')::date + 45
              AND b.amount > COALESCE((SELECT SUM(amount) FROM vendor_payments p WHERE p.bill_id = b.id), 0)`, [org]),
    q(req, `SELECT status, to_char(period_end, 'YYYY-MM-DD') AS period_end,
                   period_end <= (now() AT TIME ZONE 'Asia/Muscat')::date AS ended
            FROM payroll_runs
            WHERE organization_id = $1
            ORDER BY period_end DESC
            LIMIT 1`, [org])
  ]);

  const low = stock.rows;
  const lowNames = low.slice(0, 5).map((item) => item.name).join(', ');
  const lowMore = low.length > 5 ? `, and ${low.length - 5} more` : '';
  await upsertAlert(
    req, org, 'stock.low', 'Low stock',
    low.length ? `${low.length} ${low.length === 1 ? 'item is' : 'items are'} at or below the reorder point: ${lowNames}${lowMore}.` : '',
    low.length > 0
  );

  const visitCount = visits.rows[0].n;
  await upsertAlert(
    req, org, 'appointments.upcoming', 'Upcoming appointments',
    visitCount ? `${visitCount} ${visitCount === 1 ? 'visit is' : 'visits are'} booked for today and tomorrow.` : '',
    visitCount > 0
  );

  const openInvoices = invoices.rows[0];
  await upsertAlert(
    req, org, 'invoices.pending', 'Pending invoices',
    openInvoices.n ? `${openInvoices.n} ${openInvoices.n === 1 ? 'invoice is' : 'invoices are'} still open, ${omr(openInvoices.balance)} outstanding.` : '',
    openInvoices.n > 0
  );

  const dueBills = vendors.rows[0];
  await upsertAlert(
    req, org, 'vendors.due', 'Vendor payments',
    dueBills.n ? `${dueBills.n} vendor ${dueBills.n === 1 ? 'bill is' : 'bills are'} due soon or overdue, ${omr(dueBills.balance)} still to pay.` : '',
    dueBills.n > 0
  );

  const run = payroll.rows[0];
  let payrollBody = '';
  let payrollOn = false;
  if (!run) {
    payrollBody = 'No payroll has been run for this clinic yet.';
    payrollOn = true;
  } else if (run.status === 'draft') {
    payrollBody = `A payroll draft through ${run.period_end} is waiting to be paid.`;
    payrollOn = true;
  } else if (run.ended) {
    payrollBody = `Payroll through ${run.period_end} is posted. Draft the next run when you are ready.`;
    payrollOn = true;
  }
  await upsertAlert(req, org, 'payroll.due', 'Payroll', payrollBody, payrollOn);
}

export async function loadPreferences(req) {
  const { rows } = await q(
    req,
    `SELECT low_stock, appointments, invoices, vendor_payments, payroll, system_events
     FROM notification_preferences WHERE user_id = $1 AND organization_id = $2`,
    [req.user.id, req.user.organizationId]
  );
  return { ...DEFAULT_PREFERENCES, ...(rows[0] || {}) };
}

export async function recordSystemAlert(organizationId, title, body) {
  if (!organizationId) return;
  try {
    await adminQuery(
      `INSERT INTO notifications (organization_id, channel, title, body, status, trigger_key)
       SELECT $1, 'in_app', $2, $3, 'sent', 'system.error'
       WHERE NOT EXISTS (
         SELECT 1 FROM notifications
         WHERE organization_id = $1 AND trigger_key = 'system.error' AND title = $2
           AND channel = 'in_app' AND created_at > now() - interval '6 hours'
       )`,
      [organizationId, title, body]
    );
  } catch (error) {
    console.error('System alert was not saved.', error.message);
  }
}
