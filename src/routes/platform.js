import { Router } from 'express';
import { q, tx } from '../db.js';
import { BACKUP_TABLES, PERMISSIONS, ROLE_NAMES } from '../catalog.js';
import { asyncRoute, HttpError, assertPasswordPolicy } from '../http.js';
import { forgetAuth, hashPassword, requireAny, requireAuth, requirePermission } from '../auth.js';
import { assertClinic, assertDepartment, audit, guardSubscription, requireOrg } from '../scope.js';
import { adminQuery } from '../db.js';
import { allowsTrigger, loadPreferences, syncAlerts } from '../alerts.js';

const router = Router();
router.use(requireAuth);

router.get('/dashboard', requirePermission('reports.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinic = req.clinicId;
  const { rows } = await q(
    req,
    `SELECT
       (SELECT count(*)::int FROM patients WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2)) AS patients,
       (SELECT count(*)::int FROM appointments WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2)
          AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS appointments_today,
       (SELECT COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount ELSE -amount END), 0)::float FROM payments
          WHERE organization_id = $1 AND (received_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS revenue_today,
       (SELECT COALESCE(SUM(balance), 0)::float FROM invoices WHERE organization_id = $1 AND status IN ('open', 'partial')) AS outstanding,
       (SELECT COALESCE(json_agg(d ORDER BY d.visits DESC), '[]'::json) FROM (
          SELECT u.full_name,
                 (SELECT count(*)::int FROM appointments a WHERE a.doctor_id = u.id
                    AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS visits,
                 (SELECT count(*)::int FROM appointments a WHERE a.doctor_id = u.id AND a.status = 'completed'
                    AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS completed,
                 COALESCE((SELECT SUM(i.total * COALESCE(sp.commission_percent, 0) / 100)
                    FROM invoices i WHERE i.doctor_id = u.id AND i.status = 'paid'), 0)::float AS commission
          FROM users u
          JOIN roles r ON r.id = u.role_id AND r.key = 'doctor'
          LEFT JOIN staff_profiles sp ON sp.user_id = u.id
          WHERE u.organization_id = $1
       ) d) AS doctors,
       (SELECT count(*)::int FROM lab_orders WHERE organization_id = $1 AND ordered_at::date = CURRENT_DATE) AS lab_orders,
       (SELECT count(*)::int FROM lab_orders WHERE organization_id = $1 AND ordered_at::date = CURRENT_DATE AND status IN ('resulted', 'approved')) AS lab_reported,
       (SELECT COALESCE(SUM(total), 0)::float FROM invoices WHERE organization_id = $1 AND category = 'pharmacy' AND issued_at::date = CURRENT_DATE) AS pharmacy_sales,
       (SELECT count(*)::int FROM (
          SELECT m.id FROM medicines m LEFT JOIN stock_batches b ON b.medicine_id = m.id
          WHERE m.organization_id = $1 GROUP BY m.id, m.reorder_level
          HAVING COALESCE(SUM(b.quantity), 0) <= m.reorder_level
       ) s) AS low_stock,
       (SELECT count(*)::int FROM patients WHERE organization_id = $1 AND created_at > now() - interval '7 days') AS new_patients,
       (SELECT count(*)::int FROM encounters WHERE organization_id = $1 AND follow_up_on >= (now() AT TIME ZONE 'Asia/Muscat')::date AND follow_up_on < (now() AT TIME ZONE 'Asia/Muscat')::date + 7) AS follow_ups,
       (SELECT count(*)::int FROM appointments WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2) AND status = 'no_show'
          AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS no_shows,
       (SELECT count(*)::int FROM appointments WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2) AND status IN ('checked_in', 'in_consult')
          AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date) AS in_queue,
       (SELECT count(*)::int FROM invoices WHERE organization_id = $1 AND status IN ('open', 'partial')) AS open_invoices,
       (SELECT count(*)::int FROM claims WHERE organization_id = $1 AND status = 'submitted') AS claims_pending,
       (SELECT count(*)::int FROM beds WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2) AND status = 'occupied') AS beds_occupied,
       (SELECT count(*)::int FROM beds WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2) AND status <> 'maintenance') AS beds_ready,
       (SELECT COALESCE(json_agg(s ORDER BY s.starts_at), '[]'::json) FROM (
          SELECT a.id, a.starts_at, a.status, a.visit_type, a.token_number, a.reason,
                 p.first_name, p.last_name, p.mrn, u.full_name AS doctor_name
          FROM appointments a
          JOIN patients p ON p.id = a.patient_id
          LEFT JOIN users u ON u.id = a.doctor_id
          WHERE a.organization_id = $1 AND ($2::uuid IS NULL OR a.clinic_id = $2)
            AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
          ORDER BY a.starts_at LIMIT 12
       ) s) AS schedule,
       (SELECT COALESCE(json_agg(e ORDER BY e.expiry_on), '[]'::json) FROM (
          SELECT m.name, b.batch_no, to_char(b.expiry_on, 'YYYY-MM-DD') AS expiry_on, b.quantity
          FROM stock_batches b JOIN medicines m ON m.id = b.medicine_id
          WHERE b.organization_id = $1 AND b.quantity > 0 AND b.expiry_on < CURRENT_DATE + 90
          ORDER BY b.expiry_on LIMIT 6
       ) e) AS expiring,
       (SELECT COALESCE(json_agg(w ORDER BY w.day), '[]'::json) FROM (
          SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
            (SELECT count(*)::int FROM appointments a
              WHERE a.organization_id = $1 AND ($2::uuid IS NULL OR a.clinic_id = $2)
                AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = d::date) AS visits,
            (SELECT COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount ELSE -amount END), 0)::float FROM payments p
              WHERE p.organization_id = $1
                AND (p.received_at AT TIME ZONE 'Asia/Muscat')::date = d::date) AS revenue
          FROM generate_series((now() AT TIME ZONE 'Asia/Muscat')::date - 13, (now() AT TIME ZONE 'Asia/Muscat')::date, interval '1 day') d
       ) w) AS trend,
       (SELECT COALESCE(json_agg(h ORDER BY h.hour), '[]'::json) FROM (
          SELECT gs AS hour,
            (SELECT count(*)::int FROM appointments a
              WHERE a.organization_id = $1 AND ($2::uuid IS NULL OR a.clinic_id = $2)
                AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
                AND EXTRACT(HOUR FROM a.starts_at AT TIME ZONE 'Asia/Muscat') = gs) AS visits
          FROM generate_series(8, 19) gs
       ) h) AS hours,
       (SELECT COALESCE(json_agg(st ORDER BY st.value DESC), '[]'::json) FROM (
          SELECT status AS label, count(*)::int AS value
          FROM appointments
          WHERE organization_id = $1 AND ($2::uuid IS NULL OR clinic_id = $2)
            AND (starts_at AT TIME ZONE 'Asia/Muscat')::date >= (now() AT TIME ZONE 'Asia/Muscat')::date - 13
          GROUP BY status
       ) st) AS status_mix,
       (SELECT COALESCE(json_agg(c ORDER BY c.amount DESC), '[]'::json) FROM (
          SELECT category AS label, count(*)::int AS count, COALESCE(SUM(total), 0)::float AS amount
          FROM invoices
          WHERE organization_id = $1 AND status <> 'void'
          GROUP BY category
       ) c) AS categories`,
    [org, clinic || null]
  );
  const row = rows[0];
  res.json({
    patients: row.patients,
    appointmentsToday: row.appointments_today,
    revenueToday: row.revenue_today,
    outstanding: row.outstanding,
    doctors: row.doctors,
    labOrders: row.lab_orders,
    labReported: row.lab_reported,
    pharmacySales: row.pharmacy_sales,
    lowStock: row.low_stock,
    newPatients: row.new_patients,
    followUps: row.follow_ups,
    noShows: row.no_shows,
    inQueue: row.in_queue,
    openInvoices: row.open_invoices,
    claimsPending: row.claims_pending,
    bedsOccupied: row.beds_occupied,
    bedsReady: row.beds_ready,
    schedule: row.schedule,
    expiring: row.expiring,
    trend: row.trend,
    hours: row.hours,
    statusMix: row.status_mix,
    categories: row.categories
  });
}));

router.get('/dashboard/doctor', requirePermission('reports.read'), asyncRoute(async (req, res) => {
  if (req.user.roleKey !== 'doctor') throw new HttpError(403, 'This desk is for a doctor.');
  const org = requireOrg(req);
  const doctorId = req.user.id;
  const clinic = req.clinicId || null;
  const params = [org, doctorId, clinic];
  const [queue, upcoming, seen, followUps, labs, notices] = await Promise.all([
    q(req, `SELECT a.id, a.patient_id, a.starts_at, a.status, a.queue_status, a.token_number, a.reason, a.appointment_type,
              p.first_name, p.last_name, p.mrn
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       WHERE a.organization_id = $1 AND a.doctor_id = $2
         AND ($3::uuid IS NULL OR a.clinic_id = $3)
         AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
         AND (a.status IN ('checked_in', 'in_consult') OR a.queue_status IN ('waiting', 'called'))
       ORDER BY a.token_number NULLS LAST, a.starts_at`, params),
    q(req, `SELECT a.id, a.patient_id, a.starts_at, a.status, a.reason, a.appointment_type, a.visit_type,
              p.first_name, p.last_name, p.mrn
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       WHERE a.organization_id = $1 AND a.doctor_id = $2
         AND ($3::uuid IS NULL OR a.clinic_id = $3)
         AND a.starts_at >= now()
         AND a.status IN ('scheduled', 'confirmed')
       ORDER BY a.starts_at
       LIMIT 8`, params),
    q(req, `SELECT a.id, a.patient_id, a.starts_at, a.reason, p.first_name, p.last_name, p.mrn
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       WHERE a.organization_id = $1 AND a.doctor_id = $2
         AND ($3::uuid IS NULL OR a.clinic_id = $3)
         AND a.status = 'completed'
         AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
       ORDER BY a.starts_at DESC`, params),
    q(req, `SELECT e.id, e.patient_id, to_char(e.follow_up_on, 'YYYY-MM-DD') AS follow_up_on, e.diagnosis,
              p.first_name, p.last_name, p.mrn
       FROM encounters e
       JOIN patients p ON p.id = e.patient_id
       WHERE e.organization_id = $1 AND e.doctor_id = $2
         AND ($3::uuid IS NULL OR e.clinic_id = $3)
         AND e.follow_up_on >= (now() AT TIME ZONE 'Asia/Muscat')::date
         AND e.follow_up_on <= (now() AT TIME ZONE 'Asia/Muscat')::date + 7
       ORDER BY e.follow_up_on`, params),
    q(req, `SELECT o.id, o.patient_id, t.name, i.flag, i.critical, i.result_value, i.result_unit,
              p.first_name, p.last_name, p.mrn, o.reviewed_at
       FROM lab_orders o
       JOIN patients p ON p.id = o.patient_id
       JOIN lab_order_items i ON i.lab_order_id = o.id
       JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE o.organization_id = $1 AND o.doctor_id = $2
         AND ($3::uuid IS NULL OR o.clinic_id = $3)
         AND o.uploaded_at IS NOT NULL
         AND (o.reviewed_at IS NULL OR (i.critical = true AND i.acknowledged_at IS NULL))
       ORDER BY i.critical DESC, o.uploaded_at DESC
       LIMIT 8`, params),
    q(req, `SELECT id, title, body, trigger_key, patient_id, created_at
       FROM notifications
       WHERE organization_id = $1 AND user_id = $2 AND channel = 'in_app' AND read_at IS NULL
       ORDER BY created_at DESC
       LIMIT 8`, [org, doctorId])
  ]);
  const alerts = [
    ...labs.rows.map((row) => ({
      kind: row.critical ? 'critical' : 'lab',
      title: row.critical ? 'Critical lab result' : 'Lab result to review',
      body: `${row.first_name} ${row.last_name} · ${row.name} ${row.result_value || ''} ${row.result_unit || ''} (${row.flag || 'unflagged'})`.replace(/\s+/g, ' ').trim(),
      patientId: row.patient_id
    })),
    ...followUps.rows.map((row) => ({
      kind: 'followup',
      title: 'Follow-up due',
      body: `${row.first_name} ${row.last_name} · ${row.follow_up_on}${row.diagnosis ? ` · ${row.diagnosis}` : ''}`,
      patientId: row.patient_id
    })),
    ...notices.rows.map((row) => ({
      kind: 'notice',
      title: row.title,
      body: row.body,
      patientId: row.patient_id
    }))
  ];
  res.json({
    waiting: queue.rows.filter((row) => row.status === 'checked_in' || row.queue_status === 'waiting').length,
    inConsult: queue.rows.filter((row) => row.status === 'in_consult' || row.queue_status === 'called').length,
    seenToday: seen.rows.length,
    upcomingCount: upcoming.rows.length,
    queue: queue.rows,
    upcoming: upcoming.rows,
    seen: seen.rows,
    alerts
  });
}));

router.get('/platform/overview', requirePermission('platform.health'), asyncRoute(async (req, res) => {
  const [tenants, users, patients, revenue, usage, storage, health, activity] = await Promise.all([
    adminQuery(`SELECT o.id, o.name, o.slug, o.status, o.city, o.primary_color, o.created_at,
                       s.status AS subscription_status, s.trial_ends_at, s.current_period_end, p.name AS plan_name,
                       (SELECT count(*)::int FROM clinics c WHERE c.organization_id = o.id) AS clinics,
                       (SELECT count(*)::int FROM users u WHERE u.organization_id = o.id) AS users,
                       (SELECT count(*)::int FROM patients pt WHERE pt.organization_id = o.id) AS patients
                FROM organizations o
                LEFT JOIN subscriptions s ON s.organization_id = o.id
                LEFT JOIN subscription_plans p ON p.id = s.plan_id
                ORDER BY o.created_at DESC`),
    adminQuery(`SELECT count(*)::int AS n FROM users`),
    adminQuery(`SELECT count(*)::int AS n FROM patients`),
    adminQuery(`SELECT COALESCE(SUM(amount), 0)::float AS n FROM saas_invoices WHERE status = 'paid'`),
    adminQuery(`SELECT count(*)::int AS n FROM activity_logs WHERE created_at > now() - interval '1 day'`),
    adminQuery(`SELECT pg_database_size(current_database())::bigint AS bytes`),
    adminQuery(`SELECT now() AS database_time, current_setting('server_version') AS version`),
    adminQuery(`SELECT COALESCE(json_agg(w ORDER BY w.day), '[]'::json) AS days FROM (
      SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
        (SELECT count(*)::int FROM activity_logs a WHERE (a.created_at AT TIME ZONE 'Asia/Muscat')::date = d::date) AS events
      FROM generate_series((now() AT TIME ZONE 'Asia/Muscat')::date - 13, (now() AT TIME ZONE 'Asia/Muscat')::date, interval '1 day') d
    ) w`)
  ]);
  res.json({
    tenants: tenants.rows,
    totalUsers: users.rows[0].n,
    totalPatients: patients.rows[0].n,
    subscriptionRevenue: revenue.rows[0].n,
    apiCallsToday: usage.rows[0].n,
    storageBytes: Number(storage.rows[0].bytes),
    health: health.rows[0],
    activity: activity.rows[0].days
  });
}));

router.patch('/platform/tenants/:id', requirePermission('platform.tenants'), asyncRoute(async (req, res) => {
  const status = req.body?.status;
  if (!['trial', 'active', 'suspended', 'inactive'].includes(status)) throw new HttpError(400, 'Unknown tenant status.');
  const { rows } = await adminQuery(
    `UPDATE organizations SET status = $2 WHERE id = $1 RETURNING id, name, status`,
    [req.params.id, status]
  );
  if (!rows[0]) throw new HttpError(404, 'Tenant not found.');
  if (status === 'suspended') {
    await adminQuery(`UPDATE subscriptions SET status = 'suspended' WHERE organization_id = $1`, [req.params.id]);
  }
  if (status === 'active') {
    await adminQuery(`UPDATE subscriptions SET status = 'active' WHERE organization_id = $1 AND status IN ('suspended', 'trialing')`, [req.params.id]);
  }
  await adminQuery(
    `INSERT INTO activity_logs (organization_id, user_id, action, entity, entity_id, ip)
     VALUES ($1, $2, 'tenant.status', 'organizations', $1, $3)`,
    [req.params.id, req.user.id, req.ip]
  );
  res.json({ tenant: rows[0] });
}));

router.get('/plans', asyncRoute(async (_req, res) => {
  const { rows } = await adminQuery(`SELECT * FROM subscription_plans WHERE is_public = true ORDER BY price_monthly`);
  res.json({ plans: rows });
}));

router.post('/subscription', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = req.user.organizationId;
  if (!org) throw new HttpError(403, 'Platform accounts do not have a clinic subscription.');
  const cycle = req.body?.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const saved = await tx(req, async (client) => {
    const plan = await client.query(`SELECT * FROM subscription_plans WHERE key = $1`, [req.body?.planKey]);
    if (!plan.rowCount) throw new HttpError(404, 'Plan not found.');
    const period = new Date();
    period.setDate(period.getDate() + (cycle === 'yearly' ? 365 : 30));
    const sub = await client.query(
      `UPDATE subscriptions SET plan_id = $2, status = 'active', billing_cycle = $3, current_period_end = $4
       WHERE organization_id = $1 RETURNING *`,
      [org, plan.rows[0].id, cycle, period]
    );
    await client.query(`UPDATE organizations SET status = 'active' WHERE id = $1`, [org]);
    const amount = cycle === 'yearly' ? plan.rows[0].price_yearly : plan.rows[0].price_monthly;
    const number = `SAAS-${Date.now().toString().slice(-8)}`;
    await client.query(
      `INSERT INTO saas_invoices (organization_id, subscription_id, number, amount, status, due_on, paid_on)
       VALUES ($1, $2, $3, $4, 'paid', CURRENT_DATE, CURRENT_DATE)`,
      [org, sub.rows[0].id, number, amount]
    );
    await audit(client, req, 'subscription.changed', 'subscriptions', sub.rows[0].id, { plan: plan.rows[0].key, cycle });
    return { subscription: sub.rows[0], plan: plan.rows[0], invoice: number };
  });
  res.json(saved);
}));

router.patch('/organization', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = req.user.organizationId;
  const body = req.body || {};
  const logo = body.logoUrl;
  if (typeof logo === 'string' && logo.length) {
    const dataUrl = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(logo);
    const remote = /^https?:\/\//i.test(logo);
    if (!dataUrl && !remote) throw new HttpError(400, 'Upload a PNG, JPEG, or WebP logo.');
    if (logo.length > 2800000) throw new HttpError(400, 'Logo must be 2 MB or smaller.');
  }
  const { rows } = await q(
    req,
    `UPDATE organizations
     SET name = COALESCE($2, name), legal_name = COALESCE($3, legal_name),
         logo_url = CASE WHEN $4::text IS NULL THEN logo_url WHEN $4 = '' THEN NULL ELSE $4 END,
         primary_color = COALESCE($5, primary_color), accent_color = COALESCE($6, accent_color),
         email = COALESCE($7, email), phone = COALESCE($8, phone), address = COALESCE($9, address),
         city = COALESCE($10, city), country = COALESCE($11, country), website = COALESCE($12, website),
         settings = settings || COALESCE($13::jsonb, '{}'::jsonb)
     WHERE id = $1 RETURNING *`,
    [org, body.name || null, body.legalName || null, logo ?? null, body.primaryColor || null, body.accentColor || null, body.email || null, body.phone || null, body.address || null, body.city || null, body.country || null, body.website || null, JSON.stringify(body.settings || {})]
  );
  const header = req.get('authorization') || '';
  forgetAuth(header.startsWith('Bearer ') ? header.slice(7) : '');
  res.json({ organization: rows[0] });
}));

router.get('/facilities', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const [clinics, departments, rooms, wards, beds, services, prices, hours, holidays] = await Promise.all([
    q(req, `SELECT * FROM clinics WHERE organization_id = $1 ORDER BY is_primary DESC, name`, [org]),
    q(req, `SELECT d.*, c.name AS clinic_name, p.name AS parent_name
            FROM departments d
            JOIN clinics c ON c.id = d.clinic_id
            LEFT JOIN departments p ON p.id = d.parent_id
            WHERE d.organization_id = $1
            ORDER BY c.name, d.name`, [org]),
    q(req, `SELECT * FROM rooms WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT * FROM wards WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT b.*, w.name AS ward_name FROM beds b JOIN wards w ON w.id = b.ward_id WHERE b.organization_id = $1`, [org]),
    q(req, `SELECT * FROM services WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT * FROM service_prices WHERE organization_id = $1`, [org]),
    q(req, `SELECT * FROM working_hours WHERE organization_id = $1 ORDER BY weekday`, [org]),
    q(req, `SELECT * FROM holidays WHERE organization_id = $1 ORDER BY holiday_on`, [org])
  ]);
  res.json({
    clinics: clinics.rows,
    departments: departments.rows,
    rooms: rooms.rows,
    wards: wards.rows,
    beds: beds.rows,
    services: services.rows,
    prices: prices.rows,
    hours: hours.rows,
    holidays: holidays.rows
  });
}));

router.post('/clinics', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.name || !req.body?.code) throw new HttpError(400, 'Branch name and code are required.');
  const clinic = await tx(req, async (client) => {
    await guardSubscription(client, org, 'branches');
    const created = await client.query(
      `INSERT INTO clinics (organization_id, name, code, phone, email, address, city, timezone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [org, req.body.name, String(req.body.code).toUpperCase(), req.body.phone || null, req.body.email || null, req.body.address || null, req.body.city || null, req.body.timezone || 'Asia/Muscat']
    );
    await audit(client, req, 'clinic.created', 'clinics', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ clinic });
}));

router.post('/departments', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Department name is required.');
  assertClinic(req, req.body?.clinicId);
  if (req.body?.parentId) await assertDepartmentParent(req, org, req.body.clinicId, null, req.body.parentId);
  const code = String(req.body?.code || name.slice(0, 4)).trim().toUpperCase();
  const { rows } = await q(
    req,
    `INSERT INTO departments (organization_id, clinic_id, name, code, parent_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.clinicId, name, code, req.body.parentId || null]
  );
  res.status(201).json({ department: rows[0] });
}));

router.patch('/departments/:id', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Department name is required.');
  const current = await q(req, `SELECT * FROM departments WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Department not found.');
  const clinicId = req.body?.clinicId || current.rows[0].clinic_id;
  assertClinic(req, clinicId);
  const parentId = req.body?.parentId || null;
  if (parentId) await assertDepartmentParent(req, org, clinicId, req.params.id, parentId);
  const code = String(req.body?.code || current.rows[0].code).trim().toUpperCase();
  const { rows } = await q(
    req,
    `UPDATE departments SET name = $3, code = $4, clinic_id = $5, parent_id = $6
     WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, name, code, clinicId, parentId]
  );
  res.json({ department: rows[0] });
}));

router.delete('/departments/:id', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const [children, rooms, staff] = await Promise.all([
    q(req, `SELECT count(*)::int AS n FROM departments WHERE organization_id = $1 AND parent_id = $2`, [org, req.params.id]),
    q(req, `SELECT count(*)::int AS n FROM rooms WHERE organization_id = $1 AND department_id = $2`, [org, req.params.id]),
    q(req, `SELECT count(*)::int AS n FROM user_departments WHERE organization_id = $1 AND department_id = $2`, [org, req.params.id])
  ]);
  if (children.rows[0].n) throw new HttpError(400, 'Move or remove the teams under this department first.');
  if (rooms.rows[0].n) throw new HttpError(400, 'Rooms still use this department.');
  if (staff.rows[0].n) throw new HttpError(400, 'Staff are still assigned to this department.');
  const { rowCount } = await q(req, `DELETE FROM departments WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!rowCount) throw new HttpError(404, 'Department not found.');
  res.json({ ok: true });
}));

router.post('/rooms', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  assertClinic(req, req.body?.clinicId);
  assertDepartment(req, req.body?.departmentId);
  const type = req.body?.roomType === 'operation' ? 'operation' : 'consultation';
  const { rows } = await q(
    req,
    `INSERT INTO rooms (organization_id, clinic_id, department_id, name, room_type) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.clinicId, req.body.departmentId || null, req.body.name, type]
  );
  res.status(201).json({ room: rows[0] });
}));

router.post('/wards', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  assertClinic(req, req.body?.clinicId);
  const ward = await tx(req, async (client) => {
    const created = await client.query(
      `INSERT INTO wards (organization_id, clinic_id, name, ward_type) VALUES ($1,$2,$3,$4) RETURNING *`,
      [org, req.body.clinicId, req.body.name, req.body.wardType || 'general']
    );
    const count = Math.min(Number(req.body?.beds || 0), 30);
    for (let index = 1; index <= count; index += 1) {
      await client.query(
        `INSERT INTO beds (organization_id, clinic_id, ward_id, label) VALUES ($1,$2,$3,$4)`,
        [org, req.body.clinicId, created.rows[0].id, `${req.body.name.slice(0, 1).toUpperCase()}${index}`]
      );
    }
    return created.rows[0];
  });
  res.status(201).json({ ward });
}));

router.post('/services', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!String(req.body?.name || '').trim()) throw new HttpError(400, 'Service name is required.');
  const { rows } = await q(
    req,
    `INSERT INTO services (organization_id, name, category, base_price, duration_minutes) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.name, req.body.category || 'procedure', Number(req.body.price || 0), Number(req.body.durationMinutes || 20)]
  );
  res.status(201).json({ service: rows[0] });
}));

router.patch('/services/:id', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Service name is required.');
  const { rows } = await q(
    req,
    `UPDATE services
     SET name = $3, category = $4, base_price = $5, duration_minutes = $6, active = COALESCE($7, active)
     WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, name, req.body.category || 'procedure', Number(req.body.price || 0), Number(req.body.durationMinutes || 20), req.body.active ?? null]
  );
  if (!rows[0]) throw new HttpError(404, 'Service not found.');
  res.json({ service: rows[0] });
}));

router.delete('/services/:id', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rowCount } = await q(req, `DELETE FROM services WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!rowCount) throw new HttpError(404, 'Service not found.');
  res.json({ ok: true });
}));

router.post('/service-prices', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  assertClinic(req, req.body?.clinicId);
  const { rows } = await q(
    req,
    `INSERT INTO service_prices (organization_id, service_id, clinic_id, price)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (service_id, clinic_id) DO UPDATE SET price = EXCLUDED.price
     RETURNING *`,
    [org, req.body.serviceId, req.body.clinicId, Number(req.body.price)]
  );
  res.status(201).json({ price: rows[0] });
}));

router.post('/holidays', requirePermission('clinics.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `INSERT INTO holidays (organization_id, clinic_id, name, holiday_on) VALUES ($1,$2,$3,$4) RETURNING *`,
    [org, req.body.clinicId || null, req.body.name, req.body.holidayOn]
  );
  res.status(201).json({ holiday: rows[0] });
}));

router.get('/staff', requirePermission('appointments.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `SELECT u.id, u.full_name, u.email, u.phone, u.status, u.clinic_id, r.key AS role_key, r.name AS role_name,
            sp.designation, sp.specialization, sp.qualifications, sp.license_number, sp.license_expires_on,
            sp.consultation_fee, sp.commission_percent, sp.bio
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN staff_profiles sp ON sp.user_id = u.id
     WHERE u.organization_id = $1 AND r.key IN ('doctor', 'nurse', 'receptionist', 'pharmacist', 'lab_technician', 'accountant', 'hr_admin', 'clinic_admin', 'org_admin')
     ORDER BY u.full_name`,
    [org]
  );
  const schedules = await q(req, `SELECT * FROM doctor_schedules WHERE organization_id = $1 ORDER BY weekday, start_time`, [org]);
  const leaves = await q(
    req,
    `SELECT l.*, u.full_name FROM doctor_leaves l JOIN users u ON u.id = l.user_id WHERE l.organization_id = $1 ORDER BY l.starts_on DESC`,
    [org]
  );
  res.json({ staff: rows, schedules: schedules.rows, leaves: leaves.rows });
}));

router.post('/staff/:id/profile', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `INSERT INTO staff_profiles (user_id, organization_id, designation, specialization, qualifications, license_number, license_expires_on, consultation_fee, commission_percent, bio)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (user_id) DO UPDATE SET
       designation = EXCLUDED.designation, specialization = EXCLUDED.specialization, qualifications = EXCLUDED.qualifications,
       license_number = EXCLUDED.license_number, license_expires_on = EXCLUDED.license_expires_on,
       consultation_fee = EXCLUDED.consultation_fee, commission_percent = EXCLUDED.commission_percent, bio = EXCLUDED.bio
     RETURNING *`,
    [req.params.id, org, req.body.designation || null, req.body.specialization || null, req.body.qualifications || null, req.body.licenseNumber || null, req.body.licenseExpiresOn || null, Number(req.body.consultationFee || 0), Number(req.body.commissionPercent || 0), req.body.bio || null]
  );
  res.json({ profile: rows[0] });
}));

router.post('/staff/:id/schedules', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  assertClinic(req, req.body?.clinicId);
  const { rows } = await q(
    req,
    `INSERT INTO doctor_schedules (organization_id, user_id, clinic_id, weekday, start_time, end_time, slot_minutes)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [org, req.params.id, req.body.clinicId, Number(req.body.weekday), req.body.startTime, req.body.endTime, Number(req.body.slotMinutes || 20)]
  );
  res.status(201).json({ schedule: rows[0] });
}));

router.post('/staff/:id/leave', requirePermission('hr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `INSERT INTO doctor_leaves (organization_id, user_id, starts_on, ends_on, reason, status)
     VALUES ($1,$2,$3,$4,$5,'approved') RETURNING *`,
    [org, req.params.id, req.body.startsOn, req.body.endsOn, req.body.reason || null]
  );
  res.status(201).json({ leave: rows[0] });
}));

router.get('/users', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const users = await q(
    req,
    `SELECT u.id, u.full_name, u.email, u.phone, u.status, u.mfa_enabled, u.last_login_at, u.clinic_id,
            r.id AS role_id, r.key AS role_key, r.name AS role_name,
            COALESCE((SELECT json_agg(ud.department_id) FROM user_departments ud WHERE ud.user_id = u.id), '[]') AS department_ids
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.organization_id = $1 ORDER BY u.full_name`,
    [org]
  );
  const roles = await q(
    req,
    `SELECT r.*, COALESCE(json_agg(rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '[]') AS permissions
     FROM roles r
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     WHERE r.organization_id IS NULL OR r.organization_id = $1
     GROUP BY r.id ORDER BY r.is_system DESC, r.name`,
    [org]
  );
  res.json({ users: users.rows, roles: roles.rows, catalog: PERMISSIONS.map(([key, module, description]) => ({ key, module, description })) });
}));

router.post('/users', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const fullName = String(req.body?.fullName || '').trim();
  if (!email || !fullName || !req.body?.roleId) throw new HttpError(400, 'Name, email, and role are required.');
  assertPasswordPolicy(req.body?.password || '');
  assertClinic(req, req.body?.clinicId);
  const user = await tx(req, async (client) => {
    await guardSubscription(client, org, 'users');
    const role = await client.query(
      `SELECT id, key FROM roles WHERE id = $1 AND (organization_id IS NULL OR organization_id = $2)`,
      [req.body.roleId, org]
    );
    if (!role.rowCount || role.rows[0].key === 'super_admin') throw new HttpError(400, 'Choose a valid role.');
    const passwordHash = await hashPassword(req.body.password);
    const created = await client.query(
      `INSERT INTO users (organization_id, clinic_id, role_id, email, password_hash, full_name, phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, full_name, email`,
      [org, req.body.clinicId || null, req.body.roleId, email, passwordHash, fullName, req.body.phone || null]
    );
    if (req.body.clinicId) {
      await client.query(
        `INSERT INTO user_clinics (user_id, clinic_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [created.rows[0].id, req.body.clinicId, org]
      );
    }
    const departmentIds = Array.isArray(req.body.departmentIds)
      ? req.body.departmentIds
      : (req.body.departmentId ? [req.body.departmentId] : []);
    for (const departmentId of departmentIds) {
      const found = await client.query(`SELECT id FROM departments WHERE organization_id = $1 AND id = $2`, [org, departmentId]);
      if (!found.rowCount) throw new HttpError(400, 'Choose a department in this clinic.');
      await client.query(
        `INSERT INTO user_departments (user_id, department_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [created.rows[0].id, departmentId, org]
      );
    }
    await audit(client, req, 'user.created', 'users', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ user });
}));

router.patch('/users/:id', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (req.params.id === req.user.id && req.body?.status === 'disabled') throw new HttpError(400, 'You cannot deactivate your own account.');
  if (req.body?.status && !['active', 'disabled'].includes(req.body.status)) throw new HttpError(400, 'Unknown account status.');
  const saved = await tx(req, async (client) => {
    if (req.body?.roleId) {
      const role = await client.query(
        `SELECT id, key FROM roles WHERE id = $1 AND (organization_id IS NULL OR organization_id = $2)`,
        [req.body.roleId, org]
      );
      if (!role.rowCount || role.rows[0].key === 'super_admin') throw new HttpError(400, 'Choose a valid role.');
    }
    const updated = await client.query(
      `UPDATE users SET status = COALESCE($3, status), role_id = COALESCE($4, role_id), clinic_id = COALESCE($5, clinic_id)
       WHERE organization_id = $1 AND id = $2 RETURNING id, full_name, status`,
      [org, req.params.id, req.body?.status || null, req.body?.roleId || null, req.body?.clinicId || null]
    );
    if (!updated.rowCount) throw new HttpError(404, 'User not found.');
    if (Array.isArray(req.body?.departmentIds)) {
      await client.query(`DELETE FROM user_departments WHERE organization_id = $1 AND user_id = $2`, [org, req.params.id]);
      for (const departmentId of req.body.departmentIds) {
        const found = await client.query(`SELECT id FROM departments WHERE organization_id = $1 AND id = $2`, [org, departmentId]);
        if (!found.rowCount) throw new HttpError(400, 'Choose a department in this clinic.');
        await client.query(
          `INSERT INTO user_departments (user_id, department_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [req.params.id, departmentId, org]
        );
      }
    }
    if (req.body?.status === 'disabled') {
      await client.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [req.params.id]);
    }
    return updated.rows[0];
  });
  res.json({ user: saved });
}));

router.post('/users/:id/password', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  assertPasswordPolicy(req.body?.password || '');
  const passwordHash = await hashPassword(req.body.password);
  const { rowCount } = await q(
    req,
    `UPDATE users SET password_hash = $3, password_changed_at = now() WHERE organization_id = $1 AND id = $2`,
    [org, req.params.id, passwordHash]
  );
  if (!rowCount) throw new HttpError(404, 'User not found.');
  if (req.params.id !== req.user.id) {
    await q(req, `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [req.params.id]);
  }
  res.json({ ok: true });
}));

router.post('/roles', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  const keys = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
  if (name.length < 2) throw new HttpError(400, 'Role name is required.');
  const known = new Set(PERMISSIONS.map(([key]) => key));
  const role = await tx(req, async (client) => {
    const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const created = await client.query(
      `INSERT INTO roles (organization_id, key, name, description, is_system) VALUES ($1,$2,$3,$4,false) RETURNING *`,
      [org, key, name, req.body.description || 'Custom role']
    );
    for (const permission of keys) {
      if (!known.has(permission) || permission.startsWith('platform.')) continue;
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_key, organization_id) VALUES ($1,$2,$3)`,
        [created.rows[0].id, permission, org]
      );
    }
    await audit(client, req, 'role.created', 'roles', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ role });
}));

router.patch('/roles/:id', requirePermission('users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const keys = Array.isArray(req.body?.permissions) ? req.body.permissions : null;
  if (!keys) throw new HttpError(400, 'Choose the permissions for this role.');
  const known = new Set(PERMISSIONS.map(([key]) => key));
  const role = await tx(req, async (client) => {
    const current = await client.query(`SELECT * FROM roles WHERE id = $1 AND organization_id = $2`, [req.params.id, org]);
    if (!current.rowCount) throw new HttpError(404, 'Role not found.');
    if (current.rows[0].is_system) throw new HttpError(400, 'This role is built in. Create a custom role to choose its permissions.');
    await client.query(`DELETE FROM role_permissions WHERE role_id = $1`, [req.params.id]);
    for (const permission of keys) {
      if (!known.has(permission) || permission.startsWith('platform.')) continue;
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_key, organization_id) VALUES ($1,$2,$3)`,
        [req.params.id, permission, org]
      );
    }
    await audit(client, req, 'role.updated', 'roles', req.params.id);
    return current.rows[0];
  });
  res.json({ role });
}));

const VISIBLE = `(
  user_id = $2
  OR ($3::uuid IS NOT NULL AND patient_id = $3)
  OR (user_id IS NULL AND patient_id IS NULL AND $4::boolean)
)`;

router.get('/notifications', requirePermission('notifications.read'), asyncRoute(async (req, res) => {
  const org = req.user.organizationId;
  if (!org) return res.json({ notifications: [], unread: 0, preferences: await loadPreferences(req).catch(() => ({})) });
  try {
    await syncAlerts(req);
  } catch (error) {
    console.error('Alert refresh failed.', error.message);
  }
  const preferences = await loadPreferences(req);
  const staff = req.user.roleKey !== 'patient';
  const { rows } = await q(
    req,
    `SELECT id, title, body, status, trigger_key, created_at, read_at
     FROM notifications
     WHERE organization_id = $1 AND channel = 'in_app' AND ${VISIBLE}
     ORDER BY (read_at IS NULL) DESC, created_at DESC
     LIMIT 40`,
    [org, req.user.id, req.user.patientId, staff]
  );
  const notifications = rows.filter((row) => allowsTrigger(preferences, row.trigger_key));
  res.json({
    notifications,
    unread: notifications.filter((row) => !row.read_at).length,
    preferences
  });
}));

router.post('/notifications/read', requirePermission('notifications.read'), asyncRoute(async (req, res) => {
  const staff = req.user.roleKey !== 'patient';
  await q(
    req,
    `UPDATE notifications SET read_at = now(), status = 'read'
     WHERE organization_id = $1 AND channel = 'in_app' AND read_at IS NULL AND ${VISIBLE}`,
    [req.user.organizationId, req.user.id, req.user.patientId, staff]
  );
  res.json({ ok: true });
}));

router.post('/notifications/:id/read', requirePermission('notifications.read'), asyncRoute(async (req, res) => {
  const staff = req.user.roleKey !== 'patient';
  const { rowCount } = await q(
    req,
    `UPDATE notifications SET read_at = now(), status = 'read'
     WHERE organization_id = $1 AND id = $5 AND channel = 'in_app' AND ${VISIBLE}`,
    [req.user.organizationId, req.user.id, req.user.patientId, staff, req.params.id]
  );
  if (!rowCount) throw new HttpError(404, 'Notification not found.');
  res.json({ ok: true });
}));

router.put('/notification-preferences', requirePermission('notifications.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const current = await loadPreferences(req);
  const keys = ['low_stock', 'appointments', 'invoices', 'vendor_payments', 'payroll', 'system_events'];
  const next = { ...current };
  for (const key of keys) {
    if (typeof req.body?.[key] === 'boolean') next[key] = req.body[key];
  }
  const { rows } = await q(
    req,
    `INSERT INTO notification_preferences (user_id, organization_id, low_stock, appointments, invoices, vendor_payments, payroll, system_events)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET
       low_stock = EXCLUDED.low_stock, appointments = EXCLUDED.appointments, invoices = EXCLUDED.invoices,
       vendor_payments = EXCLUDED.vendor_payments, payroll = EXCLUDED.payroll, system_events = EXCLUDED.system_events
     RETURNING low_stock, appointments, invoices, vendor_payments, payroll, system_events`,
    [req.user.id, org, next.low_stock, next.appointments, next.invoices, next.vendor_payments, next.payroll, next.system_events]
  );
  res.json({ preferences: rows[0] });
}));

router.get('/audit', requirePermission('audit.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const activity = await q(
    req,
    `SELECT a.*, u.full_name FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.organization_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
    [org]
  );
  const logins = await q(
    req,
    `SELECT * FROM login_history WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [org]
  );
  const sessions = await q(
    req,
    `SELECT s.id, s.ip, s.user_agent, s.created_at, s.expires_at, s.revoked_at, u.full_name, u.email
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.organization_id = $1 ORDER BY s.created_at DESC LIMIT 40`,
    [org]
  );
  res.json({ activity: activity.rows, logins: logins.rows, sessions: sessions.rows });
}));

router.delete('/sessions/:id', requirePermission('audit.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  await q(req, `UPDATE sessions SET revoked_at = now() WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  res.json({ ok: true });
}));

router.get('/backup', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const dump = { version: 1, exportedAt: new Date().toISOString(), organizationId: org, tables: {} };
  const organization = await q(req, `SELECT * FROM organizations WHERE id = $1`, [org]);
  if (!organization.rowCount) throw new HttpError(404, 'Organization not found.');
  dump.organization = organization.rows[0];
  for (const table of BACKUP_TABLES) {
    const rows = await q(req, `SELECT * FROM ${table} WHERE organization_id = $1`, [org]);
    dump.tables[table] = rows.rows;
  }
  res.json(dump);
}));

router.post('/restore', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  if (req.body?.confirm !== 'RESTORE') throw new HttpError(400, 'Type RESTORE to confirm replacement of tenant data.');
  const dump = req.body?.dump;
  const org = requireOrg(req);
  if (!dump?.tables || dump.organizationId !== org) throw new HttpError(400, 'Backup does not match this organization.');
  await tx(req, async (client) => {
    for (const table of [...BACKUP_TABLES].reverse()) {
      if (!Object.hasOwn(dump.tables, table)) continue;
      await client.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
    }
    if (dump.organization) {
      await client.query(
        `UPDATE organizations SET name = $2, legal_name = $3, logo_url = $4, primary_color = $5, accent_color = $6,
         email = $7, phone = $8, address = $9, city = $10, country = $11, settings = $12
         WHERE id = $1`,
        [org, dump.organization.name, dump.organization.legal_name, dump.organization.logo_url, dump.organization.primary_color, dump.organization.accent_color, dump.organization.email, dump.organization.phone, dump.organization.address, dump.organization.city, dump.organization.country, dump.organization.settings || {}]
      );
    }
    for (const table of BACKUP_TABLES) {
      const rows = dump.tables[table] || [];
      if (!rows.length) continue;
      const meta = await client.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'atrium' AND table_name = $1`,
        [table]
      );
      const allowed = new Set(meta.rows.map((column) => column.column_name));
      for (const row of rows) {
        const columns = Object.keys(row).filter((column) => allowed.has(column) && /^[a-z_]+$/.test(column));
        if (!columns.length) continue;
        const values = columns.map((column) => row[column]);
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
        await client.query(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values
        );
      }
    }
    await audit(client, req, 'tenant.restored', 'organizations', org);
  });
  res.json({ ok: true });
}));

router.get('/integrations', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const integrations = await q(req, `SELECT id, provider, category, enabled, config FROM integrations WHERE organization_id = $1`, [org]);
  const webhooks = await q(req, `SELECT id, url, event, enabled FROM webhooks WHERE organization_id = $1`, [org]);
  res.json({ integrations: integrations.rows, webhooks: webhooks.rows, roleNames: ROLE_NAMES });
}));

router.post('/webhooks', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.url || !req.body?.event) throw new HttpError(400, 'Webhook URL and event are required.');
  const { rows } = await q(
    req,
    `INSERT INTO webhooks (organization_id, url, event, secret) VALUES ($1,$2,$3,$4) RETURNING id, url, event, enabled`,
    [org, req.body.url, req.body.event, req.body.secret || null]
  );
  res.status(201).json({ webhook: rows[0] });
}));

const CLEAR_TABLES = [
  'consult_messages', 'journal_lines', 'journal_entries', 'payments', 'invoice_lines', 'claims', 'patient_policies',
  'lab_order_items', 'lab_orders', 'imaging_orders', 'stock_movements', 'dispenses', 'prescription_items', 'prescriptions',
  'note_amendments', 'vitals', 'referrals', 'medical_certificates', 'follow_ups', 'treatment_plans', 'encounters',
  'waiting_list', 'appointments', 'purchase_order_items', 'purchase_orders', 'vendor_payments', 'vendor_bill_lines',
  'vendor_bills', 'stock_batches', 'invoices', 'payroll_items', 'payroll_runs', 'attendance', 'leave_requests',
  'notifications', 'emergency_contacts', 'allergies', 'conditions', 'surgeries', 'family_histories', 'patient_documents',
  'consents', 'patients', 'medicine_interactions', 'medicines', 'medicine_categories'
];

router.post('/data/clear', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const organization = await q(req, `SELECT name FROM organizations WHERE id = $1`, [org]);
  const name = organization.rows[0]?.name || '';
  if (String(req.body?.confirm || '') !== name) throw new HttpError(400, `Type ${name} to confirm.`);
  await tx(req, async (client) => {
    for (const table of CLEAR_TABLES) {
      await client.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
    }
    await audit(client, req, 'tenant.cleared', 'organizations', org);
  });
  res.json({ ok: true });
}));

router.get('/tax', requireAny('settings.manage', 'accounting.read', 'billing.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const from = req.query.from || null;
  const to = req.query.to || null;
  if (from && to && from > to) throw new HttpError(400, 'The start date is after the end date.');
  const [codes, output, input, invoices, bills] = await Promise.all([
    q(req, `SELECT id, code, name, rate::float AS rate, is_default, active FROM tax_codes WHERE organization_id = $1 ORDER BY code`, [org]),
    q(req, `SELECT COALESCE(SUM(tax), 0)::float AS tax
            FROM invoices
            WHERE organization_id = $1 AND status <> 'void'
              AND ($2::date IS NULL OR (issued_at AT TIME ZONE 'Asia/Muscat')::date >= $2::date)
              AND ($3::date IS NULL OR (issued_at AT TIME ZONE 'Asia/Muscat')::date <= $3::date)`, [org, from, to]),
    q(req, `SELECT COALESCE(SUM(tax), 0)::float AS tax
            FROM vendor_bills
            WHERE organization_id = $1
              AND ($2::date IS NULL OR issued_on >= $2::date)
              AND ($3::date IS NULL OR issued_on <= $3::date)`, [org, from, to]),
    q(req, `SELECT number, tax::float AS tax, tax_rate::float AS tax_rate, total::float AS total,
                   to_char((issued_at AT TIME ZONE 'Asia/Muscat')::date, 'YYYY-MM-DD') AS issued_on
            FROM invoices
            WHERE organization_id = $1 AND status <> 'void' AND tax > 0
              AND ($2::date IS NULL OR (issued_at AT TIME ZONE 'Asia/Muscat')::date >= $2::date)
              AND ($3::date IS NULL OR (issued_at AT TIME ZONE 'Asia/Muscat')::date <= $3::date)
            ORDER BY issued_at DESC LIMIT 40`, [org, from, to]),
    q(req, `SELECT number, tax::float AS tax, tax_rate::float AS tax_rate, amount::float AS amount,
                   to_char(issued_on, 'YYYY-MM-DD') AS issued_on
            FROM vendor_bills
            WHERE organization_id = $1 AND tax > 0
              AND ($2::date IS NULL OR issued_on >= $2::date)
              AND ($3::date IS NULL OR issued_on <= $3::date)
            ORDER BY issued_on DESC LIMIT 40`, [org, from, to])
  ]);
  const collected = Number(output.rows[0].tax);
  const purchase = Number(input.rows[0].tax);
  const net = Math.round((collected - purchase) * 1000) / 1000;
  res.json({
    codes: codes.rows,
    from, to,
    collected, purchase,
    payable: net > 0 ? net : 0,
    receivable: net < 0 ? Math.abs(net) : 0,
    invoices: invoices.rows,
    bills: bills.rows
  });
}));

router.post('/tax-codes', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const code = String(req.body?.code || '').trim().toUpperCase();
  const name = String(req.body?.name || '').trim();
  const rate = Number(req.body?.rate);
  if (!code || !name) throw new HttpError(400, 'A tax code needs a code and a name.');
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new HttpError(400, 'Tax rate must be between 0 and 100.');
  const saved = await tx(req, async (client) => {
    if (req.body?.isDefault) await client.query(`UPDATE tax_codes SET is_default = false WHERE organization_id = $1`, [org]);
    const created = await client.query(
      `INSERT INTO tax_codes (organization_id, code, name, rate, is_default) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [org, code, name, rate, Boolean(req.body?.isDefault)]
    );
    return created.rows[0];
  });
  res.status(201).json({ code: saved });
}));

router.patch('/tax-codes/:id', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const current = await q(req, `SELECT * FROM tax_codes WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Tax code not found.');
  const rate = req.body?.rate == null ? Number(current.rows[0].rate) : Number(req.body.rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new HttpError(400, 'Tax rate must be between 0 and 100.');
  const name = String(req.body?.name || current.rows[0].name).trim();
  const makeDefault = req.body?.isDefault === true;
  const saved = await tx(req, async (client) => {
    if (makeDefault) await client.query(`UPDATE tax_codes SET is_default = false WHERE organization_id = $1`, [org]);
    const updated = await client.query(
      `UPDATE tax_codes
       SET name = $3, rate = $4, is_default = CASE WHEN $5 THEN true ELSE is_default END,
           active = COALESCE($6, active)
       WHERE organization_id = $1 AND id = $2 RETURNING *`,
      [org, req.params.id, name, rate, makeDefault, req.body?.active ?? null]
    );
    return updated.rows[0];
  });
  res.json({ code: saved });
}));

router.delete('/tax-codes/:id', requirePermission('settings.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rowCount } = await q(req, `DELETE FROM tax_codes WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!rowCount) throw new HttpError(404, 'Tax code not found.');
  res.json({ ok: true });
}));

async function assertDepartmentParent(req, org, clinicId, departmentId, parentId) {
  if (!parentId) return;
  if (parentId === departmentId) throw new HttpError(400, 'A department cannot report to itself.');
  let cursor = parentId;
  for (let guard = 0; guard < 25; guard += 1) {
    const { rows } = await q(req, `SELECT id, clinic_id, parent_id FROM departments WHERE organization_id = $1 AND id = $2`, [org, cursor]);
    if (!rows[0]) throw new HttpError(400, 'Choose a parent department in this clinic.');
    if (rows[0].clinic_id !== clinicId) throw new HttpError(400, 'The parent department has to be in the same branch.');
    if (departmentId && rows[0].id === departmentId) throw new HttpError(400, 'A department cannot report to one of its own teams.');
    if (!rows[0].parent_id) return;
    cursor = rows[0].parent_id;
  }
  throw new HttpError(400, 'That department hierarchy is too deep.');
}

export default router;
