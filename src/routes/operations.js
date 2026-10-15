import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { q, tx, adminQuery } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { hashPassword, requireAuth, requireAny, requirePermission } from '../auth.js';
import { assertClinic, assertDepartment, audit, clinicClause, nextInvoiceNumber, notify, patientClause, requireOrg } from '../scope.js';
import { receiveBatch, wholeQty } from '../stock.js';
import { adjustInvoice, recognizeInvoice, settleInvoice, voidInvoice } from './finance.js';

const router = Router();
router.use(requireAuth);

function muscatToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Muscat', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function plusDays(iso, days) {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysBetween(earlier, later) {
  const [y1, m1, d1] = earlier.split('-').map(Number);
  const [y2, m2, d2] = later.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

function optionalLimit(value, label) {
  if (value === '' || value == null) return null;
  const amount = wholeQty(value, label);
  if (amount < 1) throw new HttpError(400, `${label} must be at least 1.`);
  return amount;
}

async function assertCategory(req, org, categoryId) {
  if (!categoryId) return null;
  const found = await q(req, `SELECT id FROM medicine_categories WHERE organization_id = $1 AND id = $2`, [org, categoryId]);
  if (!found.rowCount) throw new HttpError(400, 'Choose a category from this clinic.');
  return categoryId;
}

async function pharmacyOn(req, org) {
  const { rows } = await q(req, `SELECT settings FROM organizations WHERE id = $1`, [org]);
  return rows[0]?.settings?.pharmacyEnabled !== false;
}

function namesMatch(medicine, item) {
  const fields = [medicine.name, medicine.generic_name].filter(Boolean).map((value) => value.toLowerCase());
  const script = [item.medicine_name, item.generic_name].filter(Boolean).map((value) => value.toLowerCase());
  return fields.some((field) => script.some((name) => field.includes(name) || name.includes(field)));
}

router.get('/medicines', requireAny('pharmacy.read', 'prescriptions.write', 'inventory.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let clinicOn = '';
  if (req.clinicId) {
    params.push(req.clinicId);
    clinicOn = ` AND b.clinic_id = $${params.length}`;
  }
  const { rows } = await q(
    req,
    `SELECT m.id, m.name, m.generic_name, m.brand_name, m.form, m.strength, m.unit,
            m.reorder_level, m.sell_price::float AS sell_price, m.active, m.controlled,
            m.max_dispense_qty, m.min_days_between, m.category_id,
            c.name AS category_name, c.kind AS category_kind,
            COALESCE(SUM(b.quantity), 0)::int AS on_hand,
            to_char(MIN(b.expiry_on) FILTER (WHERE b.quantity > 0), 'YYYY-MM-DD') AS next_expiry
     FROM medicines m
     LEFT JOIN medicine_categories c ON c.id = m.category_id
     LEFT JOIN stock_batches b ON b.medicine_id = m.id ${clinicOn}
     WHERE m.organization_id = $1
     GROUP BY m.id, c.id
     ORDER BY m.name`,
    params
  );
  res.json({ medicines: rows });
}));

router.post('/medicines', requireAny('inventory.write', 'pharmacy.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Item name is required.');
  const reorder = wholeQty(req.body?.reorderLevel ?? 20, 'Reorder point');
  if (reorder < 0) throw new HttpError(400, 'Reorder point cannot be negative.');
  const price = Math.round(Number(req.body?.sellPrice || 0) * 100) / 100;
  if (!Number.isFinite(price) || price < 0) throw new HttpError(400, 'Sell price cannot be negative.');
  const categoryId = await assertCategory(req, org, req.body?.categoryId);
  const maxDispenseQty = optionalLimit(req.body?.maxDispenseQty, 'Quantity limit');
  const minDaysBetween = optionalLimit(req.body?.minDaysBetween, 'Days between dispenses');
  const { rows } = await q(
    req,
    `INSERT INTO medicines (
       organization_id, category_id, name, generic_name, brand_name, form, strength, unit,
       reorder_level, sell_price, controlled, max_dispense_qty, min_days_between
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, name, reorder_level`,
    [org, categoryId, name, req.body.genericName || null, req.body.brandName || null, req.body.form || null, req.body.strength || null, req.body.unit || 'unit', reorder, price, Boolean(req.body?.controlled), maxDispenseQty, minDaysBetween]
  );
  res.status(201).json({ medicine: rows[0] });
}));

router.patch('/medicines/:id', requireAny('inventory.write', 'pharmacy.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const current = await q(req, `SELECT * FROM medicines WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Item not found.');
  const body = req.body || {};
  const item = current.rows[0];
  const name = body.name != null ? String(body.name).trim() : item.name;
  if (!name) throw new HttpError(400, 'Item name is required.');
  const reorder = wholeQty(body.reorderLevel ?? item.reorder_level, 'Reorder point');
  if (reorder < 0) throw new HttpError(400, 'Reorder point cannot be negative.');
  const price = Math.round(Number(body.sellPrice ?? item.sell_price) * 100) / 100;
  if (!Number.isFinite(price) || price < 0) throw new HttpError(400, 'Sell price cannot be negative.');
  const categoryId = 'categoryId' in body ? await assertCategory(req, org, body.categoryId) : item.category_id;
  const controlled = 'controlled' in body ? Boolean(body.controlled) : item.controlled;
  const maxDispenseQty = 'maxDispenseQty' in body ? optionalLimit(body.maxDispenseQty, 'Quantity limit') : item.max_dispense_qty;
  const minDaysBetween = 'minDaysBetween' in body ? optionalLimit(body.minDaysBetween, 'Days between dispenses') : item.min_days_between;
  const { rows } = await q(
    req,
    `UPDATE medicines
     SET name = $3, reorder_level = $4, sell_price = $5, category_id = $6, controlled = $7,
         max_dispense_qty = $8, min_days_between = $9
     WHERE organization_id = $1 AND id = $2
     RETURNING id, name, reorder_level, controlled, category_id, max_dispense_qty, min_days_between`,
    [org, req.params.id, name, reorder, price, categoryId, controlled, maxDispenseQty, minDaysBetween]
  );
  res.json({ medicine: rows[0] });
}));

router.get('/stock', requirePermission('inventory.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const itemParams = [org];
  let clinicOn = '';
  if (req.clinicId) {
    itemParams.push(req.clinicId);
    clinicOn = ` AND b.clinic_id = $${itemParams.length}`;
  }
  const batchParams = [org];
  const clinic = clinicClause(req, 'b.clinic_id', batchParams);
  const moveParams = [org];
  const moveClinic = clinicClause(req, 'sm.clinic_id', moveParams);
  const [items, batches, movements, categories] = await Promise.all([
    q(req, `SELECT m.id, m.name, m.generic_name, m.form, m.strength, m.unit,
              m.reorder_level, m.sell_price::float AS sell_price, m.active, m.controlled,
              m.max_dispense_qty, m.min_days_between, m.category_id,
              c.name AS category_name, c.kind AS category_kind,
              COALESCE(SUM(b.quantity), 0)::int AS on_hand,
              to_char(MIN(b.expiry_on) FILTER (WHERE b.quantity > 0), 'YYYY-MM-DD') AS next_expiry
       FROM medicines m
       LEFT JOIN medicine_categories c ON c.id = m.category_id
       LEFT JOIN stock_batches b ON b.medicine_id = m.id ${clinicOn}
       WHERE m.organization_id = $1
       GROUP BY m.id, c.id
       ORDER BY m.name`, itemParams),
    q(req, `SELECT b.id, b.batch_no, b.quantity, b.cost_price::float AS cost_price,
              to_char(b.expiry_on, 'YYYY-MM-DD') AS expiry_on,
              m.id AS medicine_id, m.name AS medicine_name, m.unit, m.reorder_level,
              c.name AS clinic_name, s.name AS supplier_name
       FROM stock_batches b
       JOIN medicines m ON m.id = b.medicine_id
       JOIN clinics c ON c.id = b.clinic_id
       LEFT JOIN suppliers s ON s.id = b.supplier_id
       WHERE b.organization_id = $1 ${clinic}
       ORDER BY b.expiry_on NULLS LAST, m.name`, batchParams),
    q(req, `SELECT sm.id, sm.movement_type, sm.quantity, sm.reason, sm.created_at,
              m.name AS medicine_name, b.batch_no, c.name AS clinic_name,
              u.full_name AS created_by_name
       FROM stock_movements sm
       LEFT JOIN medicines m ON m.id = sm.medicine_id
       LEFT JOIN stock_batches b ON b.id = sm.batch_id
       LEFT JOIN clinics c ON c.id = sm.clinic_id
       LEFT JOIN users u ON u.id = COALESCE(sm.authorized_by, sm.created_by)
       WHERE sm.organization_id = $1 ${moveClinic}
       ORDER BY sm.created_at DESC
       LIMIT 200`, moveParams),
    q(req, `SELECT id, name, kind FROM medicine_categories WHERE organization_id = $1 ORDER BY name`, [org])
  ]);
  const today = muscatToday();
  const soon = plusDays(today, 90);
  const expired = batches.rows.filter((batch) => batch.quantity > 0 && batch.expiry_on && batch.expiry_on < today);
  const expiring = batches.rows.filter((batch) => batch.quantity > 0 && batch.expiry_on && batch.expiry_on >= today && batch.expiry_on <= soon);
  const low = items.rows.filter((item) => item.active && item.on_hand <= item.reorder_level);
  res.json({ items: items.rows, batches: batches.rows, movements: movements.rows, categories: categories.rows, alerts: { expired, expiring, low } });
}));

router.post('/stock/receive', requirePermission('inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinicId = req.clinicId;
  if (!clinicId) throw new HttpError(400, 'Choose a clinic before receiving stock.');
  assertClinic(req, clinicId);
  const saved = await tx(req, async (client) => {
    const received = await receiveBatch(client, {
      org,
      clinicId,
      medicineId: req.body?.medicineId,
      batchNo: req.body?.batchNo,
      expiryOn: req.body?.expiryOn,
      quantity: req.body?.quantity,
      costPrice: req.body?.costPrice,
      reason: req.body?.reason,
      userId: req.user.id
    });
    await audit(client, req, 'inventory.received', 'stock_batches', received.batchId, { quantity: received.quantity });
    return received;
  });
  res.status(201).json(saved);
}));

router.get('/pharmacy', requirePermission('pharmacy.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const enabled = await pharmacyOn(req, org);
  if (!enabled) return res.json({ enabled: false, categories: [], medicines: [], interactions: [], dispenses: [], alerts: { expired: [], expiring: [] } });
  const params = [org];
  let clinicOn = '';
  if (req.clinicId) {
    params.push(req.clinicId);
    clinicOn = ` AND b.clinic_id = $${params.length}`;
  }
  const historyParams = [org];
  const historyClinic = clinicClause(req, 'd.clinic_id', historyParams);
  const [categories, medicines, interactions, batches, dispenses] = await Promise.all([
    q(req, `SELECT id, name, kind FROM medicine_categories WHERE organization_id = $1 ORDER BY name`, [org]),
    q(req, `SELECT m.id, m.name, m.generic_name, m.form, m.strength, m.unit, m.controlled,
              m.max_dispense_qty, m.min_days_between, m.category_id, m.sell_price::float AS sell_price,
              c.name AS category_name, c.kind AS category_kind,
              COALESCE(SUM(b.quantity), 0)::int AS on_hand,
              to_char(MIN(b.expiry_on) FILTER (WHERE b.quantity > 0), 'YYYY-MM-DD') AS next_expiry
       FROM medicines m
       LEFT JOIN medicine_categories c ON c.id = m.category_id
       LEFT JOIN stock_batches b ON b.medicine_id = m.id ${clinicOn}
       WHERE m.organization_id = $1 AND m.active = true
       GROUP BY m.id, c.id
       ORDER BY m.name`, params),
    q(req, `SELECT i.id, i.severity, i.note, i.medicine_a, i.medicine_b, a.name AS medicine_a_name, b.name AS medicine_b_name
       FROM medicine_interactions i
       JOIN medicines a ON a.id = i.medicine_a
       JOIN medicines b ON b.id = i.medicine_b
       WHERE i.organization_id = $1
       ORDER BY a.name, b.name`, [org]),
    q(req, `SELECT b.id, m.name AS medicine_name, b.batch_no, b.quantity, to_char(b.expiry_on, 'YYYY-MM-DD') AS expiry_on
       FROM stock_batches b JOIN medicines m ON m.id = b.medicine_id
       WHERE b.organization_id = $1 AND b.quantity > 0 AND b.expiry_on IS NOT NULL
         ${req.clinicId ? 'AND b.clinic_id = $2' : ''}
       ORDER BY b.expiry_on`, req.clinicId ? [org, req.clinicId] : [org]),
    q(req, `SELECT d.id, d.created_at, d.prescription_id, p.first_name, p.last_name,
              ph.full_name AS pharmacist_name, au.full_name AS authorized_name,
              COALESCE(json_agg(json_build_object(
                'medicine', m.name, 'quantity', abs(sm.quantity), 'batch', b.batch_no, 'controlled', m.controlled
              ) ORDER BY m.name) FILTER (WHERE sm.id IS NOT NULL), '[]') AS lines
       FROM dispenses d
       JOIN patients p ON p.id = d.patient_id
       LEFT JOIN users ph ON ph.id = d.dispensed_by
       LEFT JOIN users au ON au.id = d.authorized_by
       LEFT JOIN stock_movements sm ON sm.dispense_id = d.id
       LEFT JOIN medicines m ON m.id = sm.medicine_id
       LEFT JOIN stock_batches b ON b.id = sm.batch_id
       WHERE d.organization_id = $1 ${historyClinic}
       GROUP BY d.id, p.id, ph.id, au.id
       ORDER BY d.created_at DESC
       LIMIT 50`, historyParams)
  ]);
  const today = muscatToday();
  const soon = plusDays(today, 90);
  res.json({
    enabled: true,
    categories: categories.rows,
    medicines: medicines.rows,
    interactions: interactions.rows,
    dispenses: dispenses.rows,
    alerts: {
      expired: batches.rows.filter((batch) => batch.expiry_on < today),
      expiring: batches.rows.filter((batch) => batch.expiry_on >= today && batch.expiry_on <= soon)
    }
  });
}));

router.post('/medicine-categories', requireAny('pharmacy.write', 'inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!(await pharmacyOn(req, org))) throw new HttpError(403, 'Pharmacy is turned off in Settings.');
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Category name is required.');
  const kind = req.body?.kind === 'equipment' ? 'equipment' : 'medication';
  const existing = await q(req, `SELECT id FROM medicine_categories WHERE organization_id = $1 AND lower(name) = lower($2)`, [org, name]);
  if (existing.rowCount) throw new HttpError(400, 'That category already exists.');
  const { rows } = await q(
    req,
    `INSERT INTO medicine_categories (organization_id, name, kind) VALUES ($1,$2,$3) RETURNING id, name, kind`,
    [org, name, kind]
  );
  res.status(201).json({ category: rows[0] });
}));

router.delete('/medicine-categories/:id', requireAny('pharmacy.write', 'inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const used = await q(req, `SELECT count(*)::int AS n FROM medicines WHERE organization_id = $1 AND category_id = $2`, [org, req.params.id]);
  if (used.rows[0].n) throw new HttpError(400, 'Move the medicines out of this category before deleting it.');
  const { rowCount } = await q(req, `DELETE FROM medicine_categories WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!rowCount) throw new HttpError(404, 'Category not found.');
  res.json({ ok: true });
}));

router.post('/medicine-interactions', requireAny('pharmacy.write', 'inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!(await pharmacyOn(req, org))) throw new HttpError(403, 'Pharmacy is turned off in Settings.');
  const left = String(req.body?.medicineA || '');
  const right = String(req.body?.medicineB || '');
  if (!left || !right || left === right) throw new HttpError(400, 'Choose two different medicines.');
  const [medicineA, medicineB] = left < right ? [left, right] : [right, left];
  const severity = req.body?.severity === 'major' ? 'major' : 'moderate';
  const note = String(req.body?.note || '').trim();
  const known = await q(req, `SELECT id FROM medicines WHERE organization_id = $1 AND id IN ($2,$3)`, [org, medicineA, medicineB]);
  if (known.rowCount !== 2) throw new HttpError(400, 'Choose medicines from this clinic.');
  const duplicate = await q(
    req,
    `SELECT id FROM medicine_interactions WHERE organization_id = $1 AND medicine_a = $2 AND medicine_b = $3`,
    [org, medicineA, medicineB]
  );
  if (duplicate.rowCount) throw new HttpError(400, 'That interaction is already recorded.');
  const { rows } = await q(
    req,
    `INSERT INTO medicine_interactions (organization_id, medicine_a, medicine_b, severity, note)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [org, medicineA, medicineB, severity, note || null]
  );
  res.status(201).json({ interaction: rows[0] });
}));

router.delete('/medicine-interactions/:id', requireAny('pharmacy.write', 'inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rowCount } = await q(req, `DELETE FROM medicine_interactions WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!rowCount) throw new HttpError(404, 'Interaction not found.');
  res.json({ ok: true });
}));

router.post('/pharmacy/dispense', requirePermission('pharmacy.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!(await pharmacyOn(req, org))) throw new HttpError(403, 'Pharmacy is turned off in Settings.');
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  const clinicId = req.body?.clinicId || req.clinicId;
  if (!req.body?.patientId || !clinicId || !lines.length) throw new HttpError(400, 'Patient, branch, and medicines are required.');
  if (!req.body?.prescriptionId) throw new HttpError(400, 'Dispensing needs an active prescription.');
  assertClinic(req, clinicId);
  const requested = new Map();
  for (const line of lines) {
    const qty = wholeQty(line.quantity, 'Quantity');
    if (!line.medicineId || qty <= 0) continue;
    requested.set(line.medicineId, (requested.get(line.medicineId) || 0) + qty);
  }
  if (!requested.size) throw new HttpError(400, 'Add at least one medicine.');
  const invoice = await tx(req, async (client) => {
    const script = await client.query(
      `SELECT id, patient_id, status FROM prescriptions WHERE organization_id = $1 AND id = $2`,
      [org, req.body.prescriptionId]
    );
    if (!script.rowCount) throw new HttpError(404, 'Prescription not found.');
    if (script.rows[0].patient_id !== req.body.patientId) throw new HttpError(400, 'That prescription is for a different patient.');
    if (script.rows[0].status !== 'active') throw new HttpError(400, 'This prescription is not active.');
    const items = await client.query(`SELECT medicine_name, generic_name FROM prescription_items WHERE prescription_id = $1`, [req.body.prescriptionId]);
    const catalog = await client.query(
      `SELECT m.id, m.name, m.generic_name, m.sell_price, m.controlled, m.max_dispense_qty, m.min_days_between, c.kind AS category_kind
       FROM medicines m
       LEFT JOIN medicine_categories c ON c.id = m.category_id
       WHERE m.organization_id = $1 AND m.id = ANY($2::uuid[])`,
      [org, [...requested.keys()]]
    );
    if (catalog.rowCount !== requested.size) throw new HttpError(400, 'Choose medicines from this clinic.');
    const today = muscatToday();
    for (const medicine of catalog.rows) {
      const qty = requested.get(medicine.id);
      if (medicine.category_kind !== 'equipment' && !items.rows.some((item) => namesMatch(medicine, item))) {
        throw new HttpError(400, `${medicine.name} is not on this prescription.`);
      }
      if (medicine.max_dispense_qty && qty > medicine.max_dispense_qty) {
        throw new HttpError(400, `${medicine.name} is limited to ${medicine.max_dispense_qty} per dispense.`);
      }
      if (medicine.min_days_between) {
        const last = await client.query(
          `SELECT to_char((MAX(d.created_at) AT TIME ZONE 'Asia/Muscat')::date, 'YYYY-MM-DD') AS last_on
           FROM dispenses d
           JOIN stock_movements sm ON sm.dispense_id = d.id
           WHERE d.organization_id = $1 AND d.patient_id = $2 AND sm.medicine_id = $3`,
          [org, req.body.patientId, medicine.id]
        );
        const lastOn = last.rows[0]?.last_on;
        if (lastOn && daysBetween(lastOn, today) < medicine.min_days_between) {
          throw new HttpError(400, `${medicine.name} was last dispensed on ${lastOn}. Wait ${medicine.min_days_between} ${Number(medicine.min_days_between) === 1 ? 'day' : 'days'} between dispenses.`);
        }
      }
    }
    if (catalog.rows.some((medicine) => medicine.controlled) && req.body?.authorizeControlled !== true) {
      throw new HttpError(400, 'A pharmacist must authorize controlled medicines before they can be dispensed.');
    }
    const recent = await client.query(
      `SELECT DISTINCT sm.medicine_id
       FROM dispenses d
       JOIN stock_movements sm ON sm.dispense_id = d.id
       WHERE d.organization_id = $1 AND d.patient_id = $2 AND d.created_at >= now() - interval '30 days'`,
      [org, req.body.patientId]
    );
    const currentIds = [...requested.keys()];
    const recentIds = recent.rows.map((row) => row.medicine_id).filter((id) => !requested.has(id));
    const clashes = await client.query(
      `SELECT a.name AS left_name, b.name AS right_name, i.severity, i.note
       FROM medicine_interactions i
       JOIN medicines a ON a.id = i.medicine_a
       JOIN medicines b ON b.id = i.medicine_b
       WHERE i.organization_id = $1
         AND (
           (i.medicine_a = ANY($2::uuid[]) AND i.medicine_b = ANY($2::uuid[]))
           OR (i.medicine_a = ANY($2::uuid[]) AND i.medicine_b = ANY($3::uuid[]))
           OR (i.medicine_b = ANY($2::uuid[]) AND i.medicine_a = ANY($3::uuid[]))
         )`,
      [org, currentIds, recentIds]
    );
    const warnings = clashes.rows.map((row) => ({
      pair: `${row.left_name} and ${row.right_name}`,
      severity: row.severity,
      note: row.note || ''
    }));
    if (warnings.length && req.body?.acknowledgeWarnings !== true) {
      throw new HttpError(400, 'Confirm the interaction warnings before dispensing.', { warnings });
    }
    const needsAuth = catalog.rows.some((medicine) => medicine.controlled);
    const dispense = await client.query(
      `INSERT INTO dispenses (organization_id, clinic_id, patient_id, prescription_id, dispensed_by, authorized_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [org, clinicId, req.body.patientId, req.body.prescriptionId, req.user.id, needsAuth ? req.user.id : null]
    );
    let subtotal = 0;
    const prepared = [];
    for (const medicine of catalog.rows) {
      const qty = requested.get(medicine.id);
      const batches = await client.query(
        `SELECT * FROM stock_batches
         WHERE organization_id = $1 AND clinic_id = $2 AND medicine_id = $3 AND quantity > 0
           AND (expiry_on IS NULL OR expiry_on >= (now() AT TIME ZONE 'Asia/Muscat')::date)
         ORDER BY expiry_on NULLS LAST
         FOR UPDATE`,
        [org, clinicId, medicine.id]
      );
      let remaining = qty;
      for (const batch of batches.rows) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, batch.quantity);
        await client.query(`UPDATE stock_batches SET quantity = quantity - $1 WHERE id = $2`, [take, batch.id]);
        await client.query(
          `INSERT INTO stock_movements (organization_id, clinic_id, medicine_id, batch_id, movement_type, quantity, reason, created_by, authorized_by, dispense_id)
           VALUES ($1,$2,$3,$4,'sale',$5,$6,$7,$8,$9)`,
          [org, clinicId, medicine.id, batch.id, -take, 'Dispensed on an authorized prescription', req.user.id, req.user.id, dispense.rows[0].id]
        );
        remaining -= take;
      }
      if (remaining > 0) throw new HttpError(400, 'Not enough unexpired stock to dispense that quantity.');
      const amount = Number(medicine.sell_price) * qty;
      subtotal += amount;
      prepared.push({ description: medicine.name, quantity: qty, unitPrice: medicine.sell_price, amount });
    }
    const number = await nextInvoiceNumber(client, org);
    const taxRate = await activeTaxRate(client, org);
    const tax = Math.round(subtotal * taxRate) / 100;
    const total = Math.max(Math.round((subtotal + tax) * 1000) / 1000, 0);
    const created = await client.query(
      `INSERT INTO invoices (organization_id, clinic_id, patient_id, number, category, status, subtotal, tax, tax_rate, total, balance)
       VALUES ($1,$2,$3,$4,'pharmacy','open',$5,$6,$7,$8,$8) RETURNING *`,
      [org, clinicId, req.body.patientId, number, subtotal, tax, taxRate, total]
    );
    for (const line of prepared) {
      await client.query(
        `INSERT INTO invoice_lines (organization_id, invoice_id, description, quantity, unit_price, amount)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [org, created.rows[0].id, line.description, line.quantity, line.unitPrice, line.amount]
      );
    }
    await client.query(`UPDATE dispenses SET invoice_id = $2 WHERE id = $1`, [dispense.rows[0].id, created.rows[0].id]);
    await recognizeInvoice(client, req, org, created.rows[0]);
    await client.query(`UPDATE prescriptions SET status = 'dispensed' WHERE id = $1 AND organization_id = $2`, [req.body.prescriptionId, org]);
    await notify(client, {
      organizationId: org,
      patientId: req.body.patientId,
      title: 'Pharmacy bill',
      body: `${number} is ready for payment.`,
      triggerKey: 'pharmacy.dispensed',
      channels: ['in_app']
    });
    await audit(client, req, 'pharmacy.dispensed', 'invoices', created.rows[0].id, { warnings: warnings.length });
    return created.rows[0];
  });
  res.status(201).json({ invoice });
}));

router.get('/suppliers', requireAny('inventory.read', 'accounting.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(req, `SELECT * FROM suppliers WHERE organization_id = $1 ORDER BY name`, [org]);
  res.json({ suppliers: rows });
}));

router.post('/suppliers', requireAny('inventory.write', 'accounting.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Vendor name is required.');
  const { rows } = await q(
    req,
    `INSERT INTO suppliers (organization_id, name, phone, email, address, contact_name, tax_number) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [org, name, req.body.phone || null, req.body.email || null, req.body.address || null, req.body.contactName || null, req.body.taxNumber || null]
  );
  res.status(201).json({ supplier: rows[0] });
}));

router.patch('/suppliers/:id', requireAny('inventory.write', 'accounting.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw new HttpError(400, 'Vendor name is required.');
  const { rows } = await q(
    req,
    `UPDATE suppliers SET name = $3, phone = $4, email = $5, address = $6, contact_name = $7, tax_number = $8
     WHERE organization_id = $1 AND id = $2
     RETURNING *`,
    [org, req.params.id, name, req.body.phone || null, req.body.email || null, req.body.address || null, req.body.contactName || null, req.body.taxNumber || null]
  );
  if (!rows.length) throw new HttpError(404, 'Vendor not found.');
  res.json({ supplier: rows[0] });
}));

router.get('/purchase-orders', requirePermission('inventory.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `SELECT po.*, s.name AS supplier_name, c.name AS clinic_name,
            COALESCE(json_agg(json_build_object('id', i.id, 'medicineId', i.medicine_id, 'medicine', m.name, 'quantity', i.quantity, 'unitCost', i.unit_cost))
              FILTER (WHERE i.id IS NOT NULL), '[]') AS items
     FROM purchase_orders po
     LEFT JOIN suppliers s ON s.id = po.supplier_id
     LEFT JOIN clinics c ON c.id = po.clinic_id
     LEFT JOIN purchase_order_items i ON i.purchase_order_id = po.id
     LEFT JOIN medicines m ON m.id = i.medicine_id
     WHERE po.organization_id = $1
     GROUP BY po.id, s.id, c.id
     ORDER BY po.ordered_on DESC`,
    [org]
  );
  res.json({ orders: rows });
}));

router.post('/purchase-orders', requirePermission('inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinicId = req.body?.clinicId || req.clinicId;
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!clinicId || !items.length) throw new HttpError(400, 'Branch and line items are required.');
  assertClinic(req, clinicId);
  const order = await tx(req, async (client) => {
    const created = await client.query(
      `INSERT INTO purchase_orders (organization_id, clinic_id, supplier_id, status, notes)
       VALUES ($1,$2,$3,'ordered',$4) RETURNING *`,
      [org, clinicId, req.body.supplierId || null, req.body.notes || null]
    );
    for (const item of items) {
      await client.query(
        `INSERT INTO purchase_order_items (organization_id, purchase_order_id, medicine_id, quantity, unit_cost)
         VALUES ($1,$2,$3,$4,$5)`,
        [org, created.rows[0].id, item.medicineId, Number(item.quantity), Number(item.unitCost || 0)]
      );
    }
    return created.rows[0];
  });
  res.status(201).json({ order });
}));

router.post('/purchase-orders/:id/receive', requirePermission('inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  await tx(req, async (client) => {
    const order = await client.query(`SELECT * FROM purchase_orders WHERE id = $1 AND organization_id = $2`, [req.params.id, org]);
    if (!order.rowCount) throw new HttpError(404, 'Purchase order not found.');
    if (order.rows[0].status === 'received') throw new HttpError(409, 'This order is already received.');
    const items = await client.query(`SELECT * FROM purchase_order_items WHERE purchase_order_id = $1`, [req.params.id]);
    for (const item of items.rows) {
      const batchNo = req.body?.batchNo || `GRN-${Date.now().toString().slice(-6)}`;
      const batch = await client.query(
        `INSERT INTO stock_batches (organization_id, clinic_id, medicine_id, supplier_id, batch_no, expiry_on, quantity, cost_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [org, order.rows[0].clinic_id, item.medicine_id, order.rows[0].supplier_id, batchNo, req.body?.expiryOn || null, item.quantity, item.unit_cost]
      );
      await client.query(
        `INSERT INTO stock_movements (organization_id, clinic_id, medicine_id, batch_id, movement_type, quantity, reason, created_by)
         VALUES ($1,$2,$3,$4,'receipt',$5,'Goods received',$6)`,
        [org, order.rows[0].clinic_id, item.medicine_id, batch.rows[0].id, item.quantity, req.user.id]
      );
    }
    await client.query(`UPDATE purchase_orders SET status = 'received' WHERE id = $1`, [req.params.id]);
    await audit(client, req, 'inventory.received', 'purchase_orders', req.params.id);
  });
  res.json({ ok: true });
}));

router.post('/stock/adjust', requirePermission('inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const quantity = wholeQty(req.body?.quantity, 'Adjustment');
  const reason = String(req.body?.reason || '').trim();
  if (!req.body?.batchId) throw new HttpError(400, 'Choose a batch.');
  if (!quantity) throw new HttpError(400, 'Enter how many units to add or remove.');
  if (reason.length < 3) throw new HttpError(400, 'A reason is required for a stock adjustment.');
  await tx(req, async (client) => {
    const batch = await client.query(`SELECT * FROM stock_batches WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [req.body.batchId, org]);
    if (!batch.rowCount) throw new HttpError(404, 'Batch not found.');
    const next = batch.rows[0].quantity + quantity;
    if (next < 0) throw new HttpError(400, 'That adjustment would make stock negative.');
    await client.query(`UPDATE stock_batches SET quantity = $1 WHERE id = $2`, [next, req.body.batchId]);
    await client.query(
      `INSERT INTO stock_movements (organization_id, clinic_id, medicine_id, batch_id, movement_type, quantity, reason, created_by, authorized_by)
       VALUES ($1,$2,$3,$4,'adjustment',$5,$6,$7,$7)`,
      [org, batch.rows[0].clinic_id, batch.rows[0].medicine_id, req.body.batchId, quantity, reason, req.user.id]
    );
    await audit(client, req, 'inventory.adjusted', 'stock_batches', req.body.batchId, { quantity, reason });
  });
  res.json({ ok: true });
}));

router.post('/stock/transfer', requirePermission('inventory.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const quantity = Number(req.body?.quantity);
  if (!req.body?.batchId || !req.body?.toClinicId || quantity <= 0) throw new HttpError(400, 'Batch, destination, and quantity are required.');
  assertClinic(req, req.body.toClinicId);
  await tx(req, async (client) => {
    const batch = await client.query(`SELECT * FROM stock_batches WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [req.body.batchId, org]);
    if (!batch.rowCount) throw new HttpError(404, 'Batch not found.');
    if (batch.rows[0].quantity < quantity) throw new HttpError(409, 'Not enough quantity in that batch.');
    await client.query(`UPDATE stock_batches SET quantity = quantity - $1 WHERE id = $2`, [quantity, batch.rows[0].id]);
    await client.query(
      `INSERT INTO stock_batches (organization_id, clinic_id, medicine_id, supplier_id, batch_no, expiry_on, quantity, cost_price)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [org, req.body.toClinicId, batch.rows[0].medicine_id, batch.rows[0].supplier_id, `${batch.rows[0].batch_no}-T`, batch.rows[0].expiry_on, quantity, batch.rows[0].cost_price]
    );
    await client.query(
      `INSERT INTO stock_movements (organization_id, clinic_id, medicine_id, batch_id, movement_type, quantity, reason, created_by)
       VALUES ($1,$2,$3,$4,'transfer_out',$5,'Branch transfer',$6)`,
      [org, batch.rows[0].clinic_id, batch.rows[0].medicine_id, batch.rows[0].id, -quantity, req.user.id]
    );
    await audit(client, req, 'inventory.transferred', 'stock_batches', req.body.batchId, { quantity });
  });
  res.json({ ok: true });
}));

async function activeTaxRate(client, org) {
  const { rows } = await client.query(
    `SELECT rate FROM tax_codes WHERE organization_id = $1 AND is_default AND active LIMIT 1`,
    [org]
  );
  return rows[0] ? Number(rows[0].rate) : 0;
}

const LINE_KINDS = ['service', 'product', 'procedure'];

function priceInvoice(lines, discountInput, taxRateInput) {
  const clean = lines.map((line) => {
    const quantity = Number(line.quantity || 1);
    const unitPrice = Number(line.unitPrice ?? line.unit_price ?? 0);
    const kind = LINE_KINDS.includes(line.kind) ? line.kind : 'service';
    return {
      description: String(line.description || '').trim(),
      quantity,
      unitPrice,
      amount: Math.round(quantity * unitPrice * 1000) / 1000,
      kind
    };
  }).filter((line) => line.description && line.quantity > 0);
  const subtotal = Math.round(clean.reduce((sum, line) => sum + line.amount, 0) * 1000) / 1000;
  const discount = Math.min(Math.max(Number(discountInput || 0), 0), subtotal);
  const taxRate = Math.min(Math.max(Number(taxRateInput || 0), 0), 100);
  const tax = Math.round((subtotal - discount) * taxRate) / 100;
  const total = Math.max(Math.round((subtotal - discount + tax) * 1000) / 1000, 0);
  return { clean, subtotal, discount, taxRate, tax, total };
}

router.get('/invoices/prepare', requirePermission('billing.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinicId = req.clinicId || null;
  let patient = null;
  if (req.query.patientId) {
    const params = [org, req.query.patientId];
    const own = patientClause(req, 'p.id', params);
    const found = await q(
      req,
      `SELECT p.id, p.first_name, p.last_name, p.mrn, p.email,
              COALESCE((
                SELECT SUM(balance) FROM invoices
                WHERE organization_id = p.organization_id AND patient_id = p.id AND status IN ('open', 'partial')
              ), 0)::float AS outstanding,
              COALESCE((
                SELECT count(*) FROM invoices
                WHERE organization_id = p.organization_id AND patient_id = p.id AND status IN ('open', 'partial')
              ), 0)::int AS open_invoices
       FROM patients p
       WHERE p.organization_id = $1 AND p.id = $2 ${own}`,
      params
    );
    if (!found.rowCount) throw new HttpError(404, 'Patient not found.');
    const cover = await q(
      req,
      `SELECT i.name AS insurer, ip.name AS plan, pp.member_number,
              to_char(pp.valid_until, 'YYYY-MM-DD') AS valid_until
       FROM patient_policies pp
       JOIN insurance_plans ip ON ip.id = pp.plan_id
       JOIN insurers i ON i.id = ip.insurer_id
       WHERE pp.organization_id = $1 AND pp.patient_id = $2 AND pp.status = 'active'
         AND (pp.valid_until IS NULL OR pp.valid_until >= (now() AT TIME ZONE 'Asia/Muscat')::date)`,
      [org, req.query.patientId]
    );
    const row = found.rows[0];
    patient = {
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      mrn: row.mrn,
      email: row.email,
      outstanding: row.outstanding,
      openInvoices: row.open_invoices,
      insurance: cover.rows
    };
  }
  const services = await q(
    req,
    `SELECT s.id, s.name, s.category, COALESCE(sp.price, s.base_price)::float AS price
     FROM services s
     LEFT JOIN service_prices sp ON sp.service_id = s.id AND sp.clinic_id = $2
     WHERE s.organization_id = $1 AND s.active
     ORDER BY s.name`,
    [org, clinicId]
  );
  const products = await q(
    req,
    `SELECT id, name, sell_price::float AS price, unit
     FROM medicines
     WHERE organization_id = $1 AND active AND sell_price > 0
     ORDER BY name`,
    [org]
  );
  const tax = await q(
    req,
    `SELECT rate::float AS rate FROM tax_codes WHERE organization_id = $1 AND is_default AND active LIMIT 1`,
    [org]
  );
  res.json({
    patient,
    services: services.rows,
    products: products.rows,
    taxRate: tax.rows[0]?.rate || 0
  });
}));

router.get('/invoices', requirePermission('billing.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let extra = '';
  if (req.query.patientId) {
    params.push(req.query.patientId);
    extra += ` AND i.patient_id = $${params.length}`;
  }
  if (req.query.date) {
    params.push(req.query.date);
    extra += ` AND (i.issued_at AT TIME ZONE 'Asia/Muscat')::date = $${params.length}::date`;
  }
  if (req.query.status === 'pending') extra += ` AND i.status = 'open'`;
  else if (req.query.status === 'overdue') extra += ` AND i.status IN ('open', 'partial') AND i.due_on < (now() AT TIME ZONE 'Asia/Muscat')::date`;
  else if (req.query.status && ['draft', 'open', 'partial', 'paid', 'void'].includes(req.query.status)) {
    params.push(req.query.status);
    extra += ` AND i.status = $${params.length}`;
  }
  const own = patientClause(req, 'i.patient_id', params);
  const clinic = clinicClause(req, 'i.clinic_id', params);
  const { rows } = await q(
    req,
    `SELECT i.*, to_char(i.due_on, 'YYYY-MM-DD') AS due_on,
            CASE
              WHEN i.status IN ('open', 'partial') AND i.due_on IS NOT NULL AND i.due_on < (now() AT TIME ZONE 'Asia/Muscat')::date THEN 'overdue'
              WHEN i.status = 'open' THEN 'pending'
              ELSE i.status
            END AS display_status,
            p.first_name, p.last_name, p.mrn, p.email AS patient_email,
            c.name AS clinic_name, c.address AS clinic_address, c.city AS clinic_city, c.phone AS clinic_phone,
            o.name AS org_name, o.legal_name, o.logo_url, o.address AS org_address, o.city AS org_city, o.phone AS org_phone, o.email AS org_email, o.website AS org_website, o.settings AS org_settings,
            COALESCE(json_agg(json_build_object(
              'id', l.id, 'description', l.description, 'kind', l.kind, 'quantity', l.quantity, 'unitPrice', l.unit_price, 'amount', l.amount
            )) FILTER (WHERE l.id IS NOT NULL), '[]') AS lines,
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', pay.id, 'amount', pay.amount, 'method', pay.method, 'kind', pay.kind,
                'reference', pay.reference, 'receivedAt', pay.received_at
              ) ORDER BY pay.received_at)
              FROM payments pay WHERE pay.invoice_id = i.id
            ), '[]') AS payments
     FROM invoices i
     LEFT JOIN patients p ON p.id = i.patient_id
     LEFT JOIN clinics c ON c.id = i.clinic_id
     LEFT JOIN organizations o ON o.id = i.organization_id
     LEFT JOIN invoice_lines l ON l.invoice_id = i.id
     WHERE i.organization_id = $1 ${extra} ${own} ${clinic}
     GROUP BY i.id, p.id, c.id, o.id
     ORDER BY i.issued_at DESC LIMIT 150`,
    params
  );
  res.json({ invoices: rows });
}));

router.post('/invoices', requirePermission('billing.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const lines = Array.isArray(req.body?.lines) ? req.body.lines.filter((line) => line.description) : [];
  if (!lines.length) throw new HttpError(400, 'Add at least one charge.');
  const clinicId = req.body?.clinicId || req.clinicId;
  assertClinic(req, clinicId);
  const categories = ['consultation', 'lab', 'pharmacy', 'procedure', 'package', 'imaging', 'other'];
  const category = categories.includes(req.body?.category) ? req.body.category : 'other';
  const payers = ['patient', 'insurance', 'corporate'];
  const invoice = await tx(req, async (client) => {
      const supplied = req.body?.taxRate;
      const taxRate = supplied === undefined || supplied === null || supplied === '' ? await activeTaxRate(client, org) : supplied;
      const priced = priceInvoice(lines, req.body?.discount, taxRate);
    if (!priced.clean.length) throw new HttpError(400, 'Add at least one charge.');
    const number = await nextInvoiceNumber(client, org);
    const created = await client.query(
      `INSERT INTO invoices (
         organization_id, clinic_id, patient_id, doctor_id, number, category, payer_type, payer_name,
         status, subtotal, discount, tax, tax_rate, total, balance, notes, due_on
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10,$11,$12,$13,$13,$14,$15) RETURNING *`,
      [
        org, clinicId || null, req.body.patientId || null, req.body.doctorId || null, number, category,
        payers.includes(req.body?.payerType) ? req.body.payerType : 'patient', req.body.payerName || null,
        priced.subtotal, priced.discount, priced.tax, priced.taxRate, priced.total, req.body.notes || null, req.body.dueOn || null
      ]
    );
    for (const line of priced.clean) {
      await client.query(
        `INSERT INTO invoice_lines (organization_id, invoice_id, description, kind, quantity, unit_price, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [org, created.rows[0].id, line.description, line.kind, line.quantity, line.unitPrice, line.amount]
      );
    }
    await recognizeInvoice(client, req, org, created.rows[0]);
    await notify(client, {
      organizationId: org,
      patientId: req.body.patientId || null,
      title: 'Invoice issued',
      body: `${number} totals ${priced.total.toFixed(3)}.`,
      triggerKey: 'invoice.issued',
      channels: ['in_app', 'email']
    });
    await audit(client, req, 'invoice.created', 'invoices', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ invoice });
}));

router.patch('/invoices/:id', requirePermission('billing.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const saved = await tx(req, async (client) => {
    const current = await client.query(`SELECT * FROM invoices WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [org, req.params.id]);
    if (!current.rowCount) throw new HttpError(404, 'Invoice not found.');
    if (current.rows[0].status === 'void') throw new HttpError(400, 'A cancelled invoice cannot be edited. Issue a new one.');
    const payments = await client.query(`SELECT count(*)::int AS n FROM payments WHERE invoice_id = $1`, [req.params.id]);
    const body = req.body || {};
    const moneyChange = Array.isArray(body.lines) || body.discount != null || body.taxRate != null;
    if (payments.rows[0].n && moneyChange) {
      throw new HttpError(400, 'This invoice already has payments. Cancel it, then issue a corrected invoice.');
    }
    let next = current.rows[0];
    if (moneyChange) {
      const existing = await client.query(`SELECT description, kind, quantity, unit_price FROM invoice_lines WHERE invoice_id = $1`, [req.params.id]);
      const source = Array.isArray(body.lines) ? body.lines : existing.rows.map((line) => ({
        description: line.description, kind: line.kind, quantity: line.quantity, unitPrice: line.unit_price
      }));
      const priced = priceInvoice(source, body.discount ?? current.rows[0].discount, body.taxRate ?? current.rows[0].tax_rate);
      if (!priced.clean.length) throw new HttpError(400, 'Add at least one charge.');
      await client.query(`DELETE FROM invoice_lines WHERE invoice_id = $1 AND organization_id = $2`, [req.params.id, org]);
      for (const line of priced.clean) {
        await client.query(
          `INSERT INTO invoice_lines (organization_id, invoice_id, description, kind, quantity, unit_price, amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [org, req.params.id, line.description, line.kind, line.quantity, line.unitPrice, line.amount]
        );
      }
      const updated = await client.query(
        `UPDATE invoices
         SET subtotal = $3, discount = $4, tax = $5, tax_rate = $6, total = $7, balance = $7,
             notes = COALESCE($8, notes), due_on = COALESCE($9::date, due_on), patient_id = COALESCE($10, patient_id)
         WHERE organization_id = $1 AND id = $2 RETURNING *`,
        [org, req.params.id, priced.subtotal, priced.discount, priced.tax, priced.taxRate, priced.total, body.notes || null, body.dueOn || null, body.patientId || null]
      );
      next = updated.rows[0];
      await adjustInvoice(client, req, org, next, current.rows[0].total);
    } else {
      const updated = await client.query(
        `UPDATE invoices SET notes = COALESCE($3, notes), due_on = COALESCE($4::date, due_on)
         WHERE organization_id = $1 AND id = $2 RETURNING *`,
        [org, req.params.id, body.notes || null, body.dueOn || null]
      );
      next = updated.rows[0];
    }
    await audit(client, req, 'invoice.updated', 'invoices', req.params.id);
    return next;
  });
  res.json({ invoice: saved });
}));

router.post('/invoices/:id/cancel', requirePermission('billing.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'A cancellation needs a reason.');
  const saved = await tx(req, async (client) => {
    const current = await client.query(`SELECT * FROM invoices WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [org, req.params.id]);
    if (!current.rowCount) throw new HttpError(404, 'Invoice not found.');
    if (current.rows[0].status === 'void') throw new HttpError(400, 'That invoice is already cancelled.');
    await voidInvoice(client, req, org, current.rows[0]);
    const updated = await client.query(
      `UPDATE invoices SET status = 'void', balance = 0, cancel_reason = $3, cancelled_at = now()
       WHERE organization_id = $1 AND id = $2 RETURNING *`,
      [org, req.params.id, reason]
    );
    await audit(client, req, 'invoice.cancelled', 'invoices', req.params.id, { reason });
    return updated.rows[0];
  });
  res.json({ invoice: saved });
}));

router.delete('/invoices/:id', requirePermission('billing.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  await tx(req, async (client) => {
    const current = await client.query(`SELECT * FROM invoices WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [org, req.params.id]);
    if (!current.rowCount) throw new HttpError(404, 'Invoice not found.');
    const payments = await client.query(`SELECT count(*)::int AS n FROM payments WHERE invoice_id = $1`, [req.params.id]);
    if (payments.rows[0].n) throw new HttpError(400, 'This invoice has payments, so it stays on file. Cancel it instead of deleting it.');
    await client.query(`DELETE FROM invoice_lines WHERE invoice_id = $1 AND organization_id = $2`, [req.params.id, org]);
    await client.query(`DELETE FROM invoices WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
    await audit(client, req, 'invoice.deleted', 'invoices', req.params.id, { number: current.rows[0].number });
  });
  res.json({ ok: true });
}));

router.post('/invoices/:id/payments', requirePermission('billing.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const amount = Number(req.body?.amount);
  const methods = ['cash', 'card', 'transfer', 'insurance', 'online'];
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, 'Enter a payment amount.');
  const method = methods.includes(req.body?.method) ? req.body.method : 'cash';
  const kind = req.body?.kind === 'refund' ? 'refund' : 'payment';
  const payment = await tx(req, async (client) => {
    const invoice = await client.query(`SELECT * FROM invoices WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [req.params.id, org]);
    if (!invoice.rowCount) throw new HttpError(404, 'Invoice not found.');
    const current = invoice.rows[0];
    if (current.status === 'void') throw new HttpError(400, 'That invoice is cancelled.');
    const delta = kind === 'refund' ? amount : -amount;
    const balance = Number(current.balance) + delta;
    if (kind === 'payment' && amount - Number(current.balance) > 0.001) throw new HttpError(409, 'Payment is larger than the balance.');
    if (kind === 'refund' && balance - Number(current.total) > 0.001) throw new HttpError(409, 'Refund exceeds the amount collected.');
    const status = balance <= 0.001 ? 'paid' : kind === 'refund' && balance >= Number(current.total) ? 'open' : 'partial';
    await client.query(`UPDATE invoices SET balance = $1, status = $2 WHERE id = $3`, [Math.max(balance, 0), status, current.id]);
    const created = await client.query(
      `INSERT INTO payments (organization_id, invoice_id, amount, method, kind, reference, received_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [org, current.id, amount, method, kind, req.body.reference || null, req.user.id]
    );
    await settleInvoice(client, req, org, current.number, created.rows[0]);
    await notify(client, {
      organizationId: org,
      patientId: current.patient_id,
      title: kind === 'refund' ? 'Refund recorded' : 'Payment received',
      body: `${amount.toFixed(2)} via ${method} on ${current.number}.`,
      triggerKey: kind === 'refund' ? 'payment.refund' : 'payment.received',
      channels: ['in_app', 'email']
    });
    await audit(client, req, `payment.${kind}`, 'payments', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ payment });
}));

router.get('/insurers', requirePermission('insurance.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const insurers = await q(req, `SELECT * FROM insurers WHERE organization_id = $1 ORDER BY name`, [org]);
  const plans = await q(
    req,
    `SELECT ip.*, i.name AS insurer_name FROM insurance_plans ip JOIN insurers i ON i.id = ip.insurer_id WHERE ip.organization_id = $1`,
    [org]
  );
  const claims = await q(
    req,
    `SELECT c.*, p.first_name, p.last_name, p.mrn FROM claims c JOIN patients p ON p.id = c.patient_id
     WHERE c.organization_id = $1 ORDER BY c.created_at DESC`,
    [org]
  );
  res.json({ insurers: insurers.rows, plans: plans.rows, claims: claims.rows });
}));

router.post('/insurers', requirePermission('insurance.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.name) throw new HttpError(400, 'Insurer name is required.');
  const { rows } = await q(
    req,
    `INSERT INTO insurers (organization_id, name, phone, email, address) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.name, req.body.phone || null, req.body.email || null, req.body.address || null]
  );
  res.status(201).json({ insurer: rows[0] });
}));

router.post('/insurance/plans', requirePermission('insurance.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.insurerId || !req.body?.name) throw new HttpError(400, 'Insurer and plan name are required.');
  const { rows } = await q(
    req,
    `INSERT INTO insurance_plans (organization_id, insurer_id, name, coverage_percent, notes)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.insurerId, req.body.name, Number(req.body.coveragePercent || 80), req.body.notes || null]
  );
  res.status(201).json({ plan: rows[0] });
}));

router.post('/insurance/policies', requirePermission('insurance.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.patientId || !req.body?.planId || !req.body?.memberNumber) throw new HttpError(400, 'Patient, plan, and member number are required.');
  const { rows } = await q(
    req,
    `INSERT INTO patient_policies (organization_id, patient_id, plan_id, member_number, valid_until, status)
     VALUES ($1,$2,$3,$4,$5,'active') RETURNING *`,
    [org, req.body.patientId, req.body.planId, req.body.memberNumber, req.body.validUntil || null]
  );
  res.status(201).json({ policy: rows[0] });
}));

router.post('/claims', requirePermission('insurance.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const amount = Number(req.body?.amount);
  if (!req.body?.patientId || !Number.isFinite(amount)) throw new HttpError(400, 'Patient and amount are required.');
  const { rows } = await q(
    req,
    `INSERT INTO claims (organization_id, patient_id, policy_id, invoice_id, amount, status, submitted_on, notes)
     VALUES ($1,$2,$3,$4,$5,$6, CURRENT_DATE, $7) RETURNING *`,
    [org, req.body.patientId, req.body.policyId || null, req.body.invoiceId || null, amount, req.body.status === 'draft' ? 'draft' : 'submitted', req.body.notes || null]
  );
  res.status(201).json({ claim: rows[0] });
}));

router.patch('/claims/:id', requirePermission('insurance.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const statuses = ['draft', 'submitted', 'approved', 'rejected', 'paid'];
  if (!statuses.includes(req.body?.status)) throw new HttpError(400, 'Unknown claim status.');
  const { rows } = await q(
    req,
    `UPDATE claims SET status = $3, notes = COALESCE($4, notes) WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, req.body.status, req.body.notes || null]
  );
  if (!rows[0]) throw new HttpError(404, 'Claim not found.');
  res.json({ claim: rows[0] });
}));

function moneyInput(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, 'Salary figures cannot be negative.');
  return Math.round(amount * 1000) / 1000;
}

async function placeEmployee(client, req, org, userId, clinicId, departmentId, departmentName) {
  if (clinicId) {
    assertClinic(req, clinicId);
    await client.query(
      `INSERT INTO user_clinics (user_id, clinic_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [userId, clinicId, org]
    );
  }
  await client.query(`DELETE FROM user_departments WHERE user_id = $1 AND organization_id = $2`, [userId, org]);
  let department = departmentId || null;
  const name = String(departmentName || '').trim();
  if (!department && name) {
    if (!clinicId) throw new HttpError(400, 'Choose a clinic before adding a department.');
    const existing = await client.query(
      `SELECT id FROM departments WHERE organization_id = $1 AND clinic_id = $2 AND lower(name) = lower($3) LIMIT 1`,
      [org, clinicId, name]
    );
    if (existing.rowCount) department = existing.rows[0].id;
    else {
      const code = name.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase() || 'DEPT';
      const created = await client.query(
        `INSERT INTO departments (organization_id, clinic_id, name, code) VALUES ($1,$2,$3,$4) RETURNING id`,
        [org, clinicId, name, code]
      );
      department = created.rows[0].id;
    }
  }
  if (department) {
    assertDepartment(req, department);
    const owned = await client.query(
      `SELECT id FROM departments WHERE id = $1 AND organization_id = $2`,
      [department, org]
    );
    if (!owned.rowCount) throw new HttpError(400, 'Choose a department in this organization.');
    await client.query(
      `INSERT INTO user_departments (user_id, department_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [userId, department, org]
    );
  }
}

async function savePay(client, org, userId, body) {
  await client.query(
    `INSERT INTO employee_pay (user_id, organization_id, base_salary, allowance, deduction)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id) DO UPDATE SET base_salary = EXCLUDED.base_salary, allowance = EXCLUDED.allowance, deduction = EXCLUDED.deduction`,
    [userId, org, moneyInput(body.baseSalary), moneyInput(body.allowance), moneyInput(body.deduction)]
  );
}

router.get('/employees', requirePermission('hr.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const term = String(req.query.q || '').trim();
  const employees = await q(
    req,
    `SELECT u.id, u.full_name, u.phone, u.job_title, u.national_id, u.nationality,
            to_char(u.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
            u.employment_status, u.clinic_id,
            CASE WHEN u.email LIKE '%@linden.local' THEN NULL ELSE u.email END AS email,
            r.id AS role_id, r.name AS role_name, r.key AS role_key,
            c.name AS clinic_name,
            d.id AS department_id, d.name AS department_name,
            COALESCE(p.base_salary, 0)::float AS base_salary,
            COALESCE(p.allowance, 0)::float AS allowance,
            COALESCE(p.deduction, 0)::float AS deduction
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN clinics c ON c.id = u.clinic_id
     LEFT JOIN LATERAL (
       SELECT dep.id, dep.name FROM user_departments ud
       JOIN departments dep ON dep.id = ud.department_id
       WHERE ud.user_id = u.id
       ORDER BY dep.name
       LIMIT 1
     ) d ON true
     LEFT JOIN employee_pay p ON p.user_id = u.id
     WHERE u.organization_id = $1 AND r.key <> 'patient'
       AND (
         $2 = ''
         OR u.full_name ILIKE '%' || $2 || '%'
         OR COALESCE(u.phone, '') ILIKE '%' || $2 || '%'
         OR u.email ILIKE '%' || $2 || '%'
         OR COALESCE(u.national_id, '') ILIKE '%' || $2 || '%'
         OR COALESCE(u.job_title, '') ILIKE '%' || $2 || '%'
         OR COALESCE(u.nationality, '') ILIKE '%' || $2 || '%'
         OR COALESCE(d.name, '') ILIKE '%' || $2 || '%'
         OR r.name ILIKE '%' || $2 || '%'
       )
     ORDER BY u.full_name`,
    [org, term]
  );
  const [departments, roles] = await Promise.all([
    q(req, `SELECT d.id, d.name, d.clinic_id, c.name AS clinic_name
            FROM departments d JOIN clinics c ON c.id = d.clinic_id
            WHERE d.organization_id = $1 ORDER BY d.name`, [org]),
    q(req, `SELECT id, key, name FROM roles
            WHERE (organization_id IS NULL OR organization_id = $1) AND key NOT IN ('super_admin', 'patient')
            ORDER BY name`, [org])
  ]);
  res.json({ employees: employees.rows, departments: departments.rows, roles: roles.rows });
}));

router.post('/employees', requireAny('hr.write', 'users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const fullName = String(req.body?.fullName || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const jobTitle = String(req.body?.jobTitle || '').trim();
  if (!fullName || !phone || !jobTitle || !req.body?.roleId) {
    throw new HttpError(400, 'Name, contact, position, and role are required.');
  }
  const employment = req.body?.employmentStatus === 'inactive' ? 'inactive' : 'active';
  const clinicId = req.body?.clinicId || req.clinicId || null;
  const email = String(req.body?.email || '').trim().toLowerCase() || `staff.${randomBytes(6).toString('hex')}@linden.local`;
  const employee = await tx(req, async (client) => {
    const role = await client.query(
      `SELECT id, key FROM roles WHERE id = $1 AND (organization_id IS NULL OR organization_id = $2)`,
      [req.body.roleId, org]
    );
    if (!role.rowCount || ['super_admin', 'patient'].includes(role.rows[0].key)) throw new HttpError(400, 'Choose a staff role.');
    if (req.body?.nationalId) {
      const duplicate = await client.query(
        `SELECT id FROM users WHERE organization_id = $1 AND national_id = $2`,
        [org, String(req.body.nationalId).trim()]
      );
      if (duplicate.rowCount) throw new HttpError(400, 'An employee with that ID card number already exists.');
    }
    const passwordHash = await hashPassword(randomBytes(18).toString('base64url'));
    const created = await client.query(
      `INSERT INTO users (
         organization_id, clinic_id, role_id, email, password_hash, full_name, phone,
         job_title, national_id, nationality, date_of_birth, employment_status, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, full_name`,
      [
        org, clinicId, req.body.roleId, email, passwordHash, fullName, phone, jobTitle,
        req.body.nationalId ? String(req.body.nationalId).trim() : null,
        req.body.nationality ? String(req.body.nationality).trim() : null,
        req.body.dateOfBirth || null,
        employment,
        employment === 'inactive' ? 'disabled' : 'active'
      ]
    );
    await placeEmployee(client, req, org, created.rows[0].id, clinicId, req.body.departmentId, req.body.departmentName);
    await savePay(client, org, created.rows[0].id, req.body);
    await audit(client, req, 'employee.created', 'users', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ employee });
}));

router.patch('/employees/:id', requireAny('hr.write', 'users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const fullName = String(req.body?.fullName || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const jobTitle = String(req.body?.jobTitle || '').trim();
  if (!fullName || !phone || !jobTitle) throw new HttpError(400, 'Name, contact, and position are required.');
  const employment = req.body?.employmentStatus === 'inactive' ? 'inactive' : 'active';
  const clinicId = req.body?.clinicId || req.clinicId || null;
  const email = String(req.body?.email || '').trim().toLowerCase();
  const employee = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT u.id, u.email, r.key AS role_key FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.organization_id = $1 AND u.id = $2 AND r.key <> 'patient'`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Employee not found.');
    if (req.body?.nationalId) {
      const duplicate = await client.query(
        `SELECT id FROM users WHERE organization_id = $1 AND national_id = $2 AND id <> $3`,
        [org, String(req.body.nationalId).trim(), req.params.id]
      );
      if (duplicate.rowCount) throw new HttpError(400, 'An employee with that ID card number already exists.');
    }
    let roleId = req.body?.roleId || null;
    if (roleId) {
      const role = await client.query(
        `SELECT id, key FROM roles WHERE id = $1 AND (organization_id IS NULL OR organization_id = $2)`,
        [roleId, org]
      );
      if (!role.rowCount || ['super_admin', 'patient'].includes(role.rows[0].key)) throw new HttpError(400, 'Choose a staff role.');
      if (current.rows[0].role_key === 'org_admin' && role.rows[0].key !== 'org_admin') {
        const others = await client.query(
          `SELECT count(*)::int AS count FROM users u JOIN roles r ON r.id = u.role_id
           WHERE u.organization_id = $1 AND r.key = 'org_admin' AND u.id <> $2`,
          [org, req.params.id]
        );
        if (!others.rows[0].count) throw new HttpError(400, 'Keep at least one organization admin.');
      }
    }
    const nextEmail = email || current.rows[0].email;
    const updated = await client.query(
      `UPDATE users SET
         full_name = $3, phone = $4, job_title = $5, national_id = $6, nationality = $7, date_of_birth = $8,
         employment_status = $9, status = $10, clinic_id = $11, email = $12, role_id = COALESCE($13, role_id)
       WHERE organization_id = $1 AND id = $2
       RETURNING id, full_name, employment_status`,
      [
        org, req.params.id, fullName, phone, jobTitle,
        req.body.nationalId ? String(req.body.nationalId).trim() : null,
        req.body.nationality ? String(req.body.nationality).trim() : null,
        req.body.dateOfBirth || null,
        employment,
        employment === 'inactive' ? 'disabled' : 'active',
        clinicId,
        nextEmail,
        roleId
      ]
    );
    await placeEmployee(client, req, org, req.params.id, clinicId, req.body.departmentId, req.body.departmentName);
    await savePay(client, org, req.params.id, req.body);
    await audit(client, req, 'employee.updated', 'users', req.params.id);
    return updated.rows[0];
  });
  if (employment === 'inactive') {
    await adminQuery(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [req.params.id]);
  }
  res.json({ employee });
}));

router.delete('/employees/:id', requireAny('hr.write', 'users.manage'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (req.params.id === req.user.id) throw new HttpError(400, 'You cannot delete your own account.');
  await tx(req, async (client) => {
    const current = await client.query(
      `SELECT u.id, r.key AS role_key FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.organization_id = $1 AND u.id = $2 AND r.key <> 'patient'`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Employee not found.');
    if (current.rows[0].role_key === 'org_admin') {
      const others = await client.query(
        `SELECT count(*)::int AS count FROM users u JOIN roles r ON r.id = u.role_id
         WHERE u.organization_id = $1 AND r.key = 'org_admin' AND u.id <> $2`,
        [org, req.params.id]
      );
      if (!others.rows[0].count) throw new HttpError(400, 'Keep at least one organization admin.');
    }
    const history = await client.query(
      `SELECT
         (SELECT count(*) FROM payroll_items WHERE user_id = $1) +
         (SELECT count(*) FROM appointments WHERE doctor_id = $1) +
         (SELECT count(*) FROM encounters WHERE doctor_id = $1) AS records`,
      [req.params.id]
    );
    if (Number(history.rows[0].records) > 0) {
      throw new HttpError(400, 'This employee has payroll or clinical history, so the record stays. Mark them inactive instead.');
    }
    await audit(client, req, 'employee.deleted', 'users', req.params.id);
    await client.query(`DELETE FROM users WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  });
  res.json({ ok: true });
}));

router.get('/hr', requirePermission('hr.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const staff = await q(
    req,
    `SELECT u.id, u.full_name, u.email, u.phone, u.status, r.name AS role_name, r.key AS role_key,
            sp.designation, sp.specialization, c.name AS clinic_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN staff_profiles sp ON sp.user_id = u.id
     LEFT JOIN clinics c ON c.id = u.clinic_id
     WHERE u.organization_id = $1 AND r.key <> 'patient'
     ORDER BY u.full_name`,
    [org]
  );
  const attendance = await q(
    req,
    `SELECT a.*, u.full_name FROM attendance a JOIN users u ON u.id = a.user_id
     WHERE a.organization_id = $1 AND a.work_date = CURRENT_DATE ORDER BY u.full_name`,
    [org]
  );
  const leave = await q(
    req,
    `SELECT l.*, u.full_name FROM leave_requests l JOIN users u ON u.id = l.user_id
     WHERE l.organization_id = $1 ORDER BY l.created_at DESC`,
    [org]
  );
  const shifts = await q(req, `SELECT s.*, c.name AS clinic_name FROM shifts s JOIN clinics c ON c.id = s.clinic_id WHERE s.organization_id = $1`, [org]);
  res.json({ staff: staff.rows, attendance: attendance.rows, leave: leave.rows, shifts: shifts.rows });
}));

router.post('/hr/attendance', requirePermission('hr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.userId) throw new HttpError(400, 'Choose a staff member.');
  const { rows } = await q(
    req,
    `INSERT INTO attendance (organization_id, user_id, clinic_id, work_date, clock_in, status)
     VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), now(), $5)
     ON CONFLICT (user_id, work_date)
     DO UPDATE SET clock_out = now(), status = EXCLUDED.status
     RETURNING *`,
    [org, req.body.userId, req.body.clinicId || req.clinicId, req.body.workDate || null, req.body.status || 'present']
  );
  res.status(201).json({ attendance: rows[0] });
}));

router.post('/hr/leave', requirePermission('hr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.userId || !req.body?.startsOn || !req.body?.endsOn) throw new HttpError(400, 'Staff member and dates are required.');
  const { rows } = await q(
    req,
    `INSERT INTO leave_requests (organization_id, user_id, starts_on, ends_on, leave_type, reason, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [org, req.body.userId, req.body.startsOn, req.body.endsOn, req.body.leaveType || 'annual', req.body.reason || null, req.body.status || 'pending']
  );
  res.status(201).json({ leave: rows[0] });
}));

router.patch('/hr/leave/:id', requirePermission('hr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!['approved', 'rejected', 'pending'].includes(req.body?.status)) throw new HttpError(400, 'Unknown leave status.');
  const { rows } = await q(
    req,
    `UPDATE leave_requests SET status = $3 WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, req.body.status]
  );
  if (!rows[0]) throw new HttpError(404, 'Leave request not found.');
  res.json({ leave: rows[0] });
}));

export default router;
