import { Router } from 'express';
import { q, tx } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { requireAuth, requirePermission } from '../auth.js';
import { assertClinic, audit, clinicClause, guardSubscription, nextMrn, patientClause, requireOrg } from '../scope.js';

const router = Router();
router.use(requireAuth);

function can(req, key) {
  return Boolean(req.user?.isSuper || req.user?.permissions?.includes('*') || req.user?.permissions?.includes(key));
}

async function findDuplicates(query, org, body, exceptId) {
  const first = String(body.firstName || body.first_name || '').trim();
  const last = String(body.lastName || body.last_name || '').trim();
  const phone = String(body.phone || '').trim();
  const email = String(body.email || '').trim();
  const nationalId = String(body.nationalId || body.national_id || '').trim();
  const dob = body.dob || null;
  const { rows } = await query(
    `SELECT id, mrn, first_name, last_name, phone, email, to_char(dob, 'YYYY-MM-DD') AS dob, national_id
     FROM patients
     WHERE organization_id = $1
       AND ($2::uuid IS NULL OR id <> $2)
       AND (
         ($3 <> '' AND $4 <> '' AND lower(first_name) = lower($3) AND lower(last_name) = lower($4) AND dob IS NOT DISTINCT FROM $5::date)
         OR ($6 <> '' AND phone = $6)
         OR ($7 <> '' AND lower(email) = lower($7))
         OR ($8 <> '' AND national_id = $8)
       )
     LIMIT 8`,
    [org, exceptId || null, first, last, dob, phone, email, nationalId]
  );
  return rows;
}

async function attachPolicy(client, org, patientId, body) {
  const insurerName = String(body.insurerName || '').trim();
  const policyNumber = String(body.policyNumber || '').trim();
  if (!insurerName || !policyNumber) return;
  let insurer = await client.query(
    `SELECT id FROM insurers WHERE organization_id = $1 AND lower(name) = lower($2) LIMIT 1`,
    [org, insurerName]
  );
  if (!insurer.rowCount) {
    insurer = await client.query(`INSERT INTO insurers (organization_id, name) VALUES ($1, $2) RETURNING id`, [org, insurerName]);
  }
  let plan = await client.query(
    `SELECT id FROM insurance_plans WHERE organization_id = $1 AND insurer_id = $2 AND name = 'Standard' LIMIT 1`,
    [org, insurer.rows[0].id]
  );
  if (!plan.rowCount) {
    plan = await client.query(
      `INSERT INTO insurance_plans (organization_id, insurer_id, name) VALUES ($1, $2, 'Standard') RETURNING id`,
      [org, insurer.rows[0].id]
    );
  }
  await client.query(
    `INSERT INTO patient_policies (organization_id, patient_id, plan_id, member_number, valid_until)
     VALUES ($1, $2, $3, $4, $5)`,
    [org, patientId, plan.rows[0].id, policyNumber, body.policyExpires || null]
  );
}

router.get('/', requirePermission('patients.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  const term = String(req.query.q || '').trim();
  let search = '';
  if (term) {
    params.push(`%${term}%`);
    search = ` AND (
      p.first_name ILIKE $${params.length} OR p.last_name ILIKE $${params.length}
      OR (p.first_name || ' ' || p.last_name) ILIKE $${params.length}
      OR p.mrn ILIKE $${params.length} OR COALESCE(p.phone, '') ILIKE $${params.length}
      OR COALESCE(p.email, '') ILIKE $${params.length} OR COALESCE(p.national_id, '') ILIKE $${params.length}
      OR COALESCE(p.address, '') ILIKE $${params.length} OR COALESCE(p.city, '') ILIKE $${params.length}
    )`;
  }
  if (req.query.dob) {
    params.push(req.query.dob);
    search += ` AND p.dob = $${params.length}::date`;
  }
  if (req.query.address) {
    params.push(`%${String(req.query.address).trim()}%`);
    search += ` AND (COALESCE(p.address, '') ILIKE $${params.length} OR COALESCE(p.city, '') ILIKE $${params.length})`;
  }
  const clinic = clinicClause(req, 'p.clinic_id', params);
  const own = patientClause(req, 'p.id', params);
  const { rows } = await q(
    req,
    `SELECT p.*, c.name AS clinic_name
     FROM patients p
     LEFT JOIN clinics c ON c.id = p.clinic_id
     WHERE p.organization_id = $1 ${search} ${clinic} ${own}
     ORDER BY p.created_at DESC
     LIMIT 150`,
    params
  );
  res.json({ patients: rows });
}));

router.get('/duplicates', requirePermission('patients.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const duplicates = await findDuplicates((text, params) => q(req, text, params), org, req.query);
  res.json({ duplicates });
}));

router.post('/', requirePermission('patients.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = req.body || {};
  const firstName = String(body.firstName || '').trim();
  const lastName = String(body.lastName || '').trim();
  if (!firstName || !lastName) throw new HttpError(400, 'First and last name are required.');
  assertClinic(req, body.clinicId);
  const patient = await tx(req, async (client) => {
    const duplicates = await findDuplicates((text, params) => client.query(text, params), org, body);
    if (duplicates.length && !body.confirmDuplicate) {
      throw new HttpError(400, 'A patient with the same name and date of birth, phone, email, or civic ID is already on file.', { duplicates });
    }
    await guardSubscription(client, org, 'patients');
    const orgRow = await client.query(`SELECT slug FROM organizations WHERE id = $1`, [org]);
    const mrn = await nextMrn(client, org, orgRow.rows[0]?.slug);
    const inserted = await client.query(
      `INSERT INTO patients (
         organization_id, clinic_id, mrn, first_name, last_name, dob, sex, blood_group,
         phone, email, address, city, national_id, nationality, photo_url, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        org,
        body.clinicId || req.clinicId || null,
        mrn,
        firstName,
        lastName,
        body.dob || null,
        body.sex || null,
        body.bloodGroup || null,
        body.phone || null,
        body.email || null,
        body.address || null,
        body.city || null,
        body.nationalId || null,
        body.nationality || null,
        body.photoUrl && String(body.photoUrl).length < 250000 ? body.photoUrl : null,
        body.notes || null
      ]
    );
    const patientId = inserted.rows[0].id;
    if (body.emergencyName && body.emergencyPhone) {
      await client.query(
        `INSERT INTO emergency_contacts (organization_id, patient_id, name, relationship, phone)
         VALUES ($1, $2, $3, $4, $5)`,
        [org, patientId, body.emergencyName, body.emergencyRelationship || null, body.emergencyPhone]
      );
    }
    const allergyNames = String(body.allergies || '').split(',').map((item) => item.trim()).filter(Boolean);
    for (const substance of allergyNames) {
      await client.query(
        `INSERT INTO allergies (organization_id, patient_id, substance) VALUES ($1, $2, $3)`,
        [org, patientId, substance]
      );
    }
    await attachPolicy(client, org, patientId, body);
    await audit(client, req, 'patient.created', 'patients', patientId, { mrn });
    return inserted.rows[0];
  });
  res.status(201).json({ patient });
}));

router.get('/:id/chart', requirePermission('patients.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org, req.params.id];
  const own = patientClause(req, 'p.id', params);
  const { rows } = await q(
    req,
    `SELECT p.id, p.mrn, p.first_name, p.last_name, p.sex, p.blood_group, p.phone, p.email,
            p.address, p.city, p.national_id, p.nationality, p.notes, p.clinic_id, p.created_at,
            to_char(p.dob, 'YYYY-MM-DD') AS dob, c.name AS clinic_name
     FROM patients p
     LEFT JOIN clinics c ON c.id = p.clinic_id
     WHERE p.organization_id = $1 AND p.id = $2 ${own}`,
    params
  );
  if (!rows[0]) throw new HttpError(404, 'Patient not found.');
  const id = rows[0].id;
  const clinical = can(req, 'emr.read');
  const scripts = can(req, 'prescriptions.read');
  const lab = can(req, 'lab.read');
  const imaging = can(req, 'imaging.read');
  const visits = can(req, 'appointments.read');
  const empty = Promise.resolve({ rows: [] });
  const [
    contacts, policies, documents, allergies, conditions, surgeries, family,
    vitals, encounters, amendments, referrals, followUps, plans, prescriptions, labOrders, imagingOrders, appointments
  ] = await Promise.all([
    q(req, `SELECT id, name, relationship, phone FROM emergency_contacts WHERE organization_id = $1 AND patient_id = $2`, [org, id]),
    q(req, `SELECT pp.id, pp.member_number, to_char(pp.valid_until, 'YYYY-MM-DD') AS valid_until, pp.status,
              ip.name AS plan_name, i.name AS insurer_name
       FROM patient_policies pp
       JOIN insurance_plans ip ON ip.id = pp.plan_id
       JOIN insurers i ON i.id = ip.insurer_id
       WHERE pp.organization_id = $1 AND pp.patient_id = $2`, [org, id]),
    q(req, `SELECT id, title, category, file_url, created_at FROM patient_documents WHERE organization_id = $1 AND patient_id = $2 ORDER BY created_at DESC`, [org, id]),
    clinical ? q(req, `SELECT id, substance, reaction, severity, to_char(noted_on, 'YYYY-MM-DD') AS noted_on FROM allergies WHERE organization_id = $1 AND patient_id = $2 ORDER BY noted_on DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, name, status, to_char(diagnosed_on, 'YYYY-MM-DD') AS diagnosed_on, notes FROM conditions WHERE organization_id = $1 AND patient_id = $2 ORDER BY diagnosed_on DESC NULLS LAST`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, procedure_name, to_char(performed_on, 'YYYY-MM-DD') AS performed_on, facility, notes FROM surgeries WHERE organization_id = $1 AND patient_id = $2 ORDER BY performed_on DESC NULLS LAST`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, relation, condition, notes FROM family_histories WHERE organization_id = $1 AND patient_id = $2`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, systolic, diastolic, pulse, temperature_c, spo2, respiratory_rate, weight_kg, height_cm, recorded_at FROM vitals WHERE organization_id = $1 AND patient_id = $2 ORDER BY recorded_at DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT e.id, e.subjective, e.objective, e.assessment, e.plan, e.symptoms, e.diagnosis, e.treatment_plan, e.procedure_note,
              e.note_status, to_char(e.follow_up_on, 'YYYY-MM-DD') AS follow_up_on, e.created_at, e.signed_at, u.full_name AS doctor_name
       FROM encounters e LEFT JOIN users u ON u.id = e.doctor_id
       WHERE e.organization_id = $1 AND e.patient_id = $2 ORDER BY e.created_at DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT a.id, a.encounter_id, a.reason, a.created_at, u.full_name AS amended_by_name
       FROM note_amendments a LEFT JOIN users u ON u.id = a.amended_by
       WHERE a.organization_id = $1 AND a.encounter_id IN (SELECT id FROM encounters WHERE patient_id = $2)
       ORDER BY a.created_at DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, referred_to, specialty, urgency, reason, status, created_at FROM referrals WHERE organization_id = $1 AND patient_id = $2 ORDER BY created_at DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, to_char(scheduled_on, 'YYYY-MM-DD') AS scheduled_on, follow_type, notes, status, created_at FROM follow_ups WHERE organization_id = $1 AND patient_id = $2 ORDER BY scheduled_on DESC`, [org, id]) : empty,
    clinical ? q(req, `SELECT id, title, plan, status, created_at FROM treatment_plans WHERE organization_id = $1 AND patient_id = $2 ORDER BY created_at DESC`, [org, id]) : empty,
    scripts ? q(req, `SELECT pr.id, pr.notes, pr.status, pr.created_at, u.full_name AS doctor_name,
              COALESCE(json_agg(json_build_object(
                'id', pi.id, 'medicineName', pi.medicine_name, 'dosage', pi.dosage, 'route', pi.route,
                'frequency', pi.frequency, 'duration', pi.duration, 'refills', pi.refills, 'instructions', pi.instructions
              )) FILTER (WHERE pi.id IS NOT NULL), '[]') AS items
       FROM prescriptions pr
       LEFT JOIN users u ON u.id = pr.doctor_id
       LEFT JOIN prescription_items pi ON pi.prescription_id = pr.id
       WHERE pr.organization_id = $1 AND pr.patient_id = $2
       GROUP BY pr.id, u.full_name
       ORDER BY pr.created_at DESC`, [org, id]) : empty,
    lab ? q(req, `SELECT o.id, o.status, o.priority, o.notes, o.ordered_at, o.authorized_at, o.cancel_reason, d.full_name AS doctor_name,
              COALESCE(json_agg(json_build_object(
                'id', i.id, 'name', t.name, 'status', i.status, 'resultValue', i.result_value, 'resultUnit', COALESCE(i.result_unit, t.unit),
                'flag', i.flag, 'refLow', COALESCE(i.ref_low_used, t.ref_low), 'refHigh', COALESCE(i.ref_high_used, t.ref_high), 'refText', COALESCE(i.ref_text_used, t.ref_text),
                'specimenLabel', i.specimen_label, 'specimenStatus', i.specimen_status, 'critical', i.critical, 'acknowledgedAt', i.acknowledged_at
              )) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM lab_orders o
       LEFT JOIN users d ON d.id = o.doctor_id
       LEFT JOIN lab_order_items i ON i.lab_order_id = o.id
       LEFT JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE o.organization_id = $1 AND o.patient_id = $2
       GROUP BY o.id, d.full_name
       ORDER BY o.ordered_at DESC`, [org, id]) : empty,
    imaging ? q(req, `SELECT o.id, o.modality, o.study_name, o.status, o.clinical_info, o.report, o.attachment_url,
              o.ordered_at, o.reported_at, o.verified_at, o.reviewed_at, d.full_name AS doctor_name
       FROM imaging_orders o LEFT JOIN users d ON d.id = o.doctor_id
       WHERE o.organization_id = $1 AND o.patient_id = $2 ORDER BY o.ordered_at DESC`, [org, id]) : empty,
    visits ? q(req, `SELECT a.id, a.status, a.visit_type, a.reason, a.token_number, a.queue_status, a.starts_at, u.full_name AS doctor_name
       FROM appointments a LEFT JOIN users u ON u.id = a.doctor_id
       WHERE a.organization_id = $1 AND a.patient_id = $2 ORDER BY a.starts_at DESC LIMIT 40`, [org, id]) : empty
  ]);
  res.json({
    access: { clinical, prescriptions: scripts, lab, imaging, appointments: visits },
    patient: rows[0],
    contacts: contacts.rows,
    policies: policies.rows,
    documents: documents.rows,
    allergies: allergies.rows,
    conditions: conditions.rows,
    surgeries: surgeries.rows,
    family: family.rows,
    vitals: vitals.rows,
    encounters: encounters.rows,
    amendments: amendments.rows,
    referrals: referrals.rows,
    followUps: followUps.rows,
    plans: plans.rows,
    prescriptions: prescriptions.rows,
    labOrders: labOrders.rows,
    imaging: imagingOrders.rows,
    appointments: appointments.rows
  });
}));

router.get('/:id', requirePermission('patients.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org, req.params.id];
  const own = patientClause(req, 'p.id', params);
  const { rows } = await q(
    req,
    `SELECT p.*, c.name AS clinic_name FROM patients p
     LEFT JOIN clinics c ON c.id = p.clinic_id
     WHERE p.organization_id = $1 AND p.id = $2 ${own}`,
    params
  );
  if (!rows[0]) throw new HttpError(404, 'Patient not found.');
  const id = rows[0].id;
  const [contacts, allergies, conditions, surgeries, family, documents, consents, policies] = await Promise.all([
    q(req, `SELECT * FROM emergency_contacts WHERE organization_id = $1 AND patient_id = $2`, [org, id]),
    q(req, `SELECT * FROM allergies WHERE organization_id = $1 AND patient_id = $2 ORDER BY noted_on DESC`, [org, id]),
    q(req, `SELECT * FROM conditions WHERE organization_id = $1 AND patient_id = $2 ORDER BY diagnosed_on DESC NULLS LAST`, [org, id]),
    q(req, `SELECT * FROM surgeries WHERE organization_id = $1 AND patient_id = $2 ORDER BY performed_on DESC NULLS LAST`, [org, id]),
    q(req, `SELECT * FROM family_histories WHERE organization_id = $1 AND patient_id = $2`, [org, id]),
    q(req, `SELECT * FROM patient_documents WHERE organization_id = $1 AND patient_id = $2 ORDER BY created_at DESC`, [org, id]),
    q(req, `SELECT * FROM consents WHERE organization_id = $1 AND patient_id = $2 ORDER BY recorded_at DESC`, [org, id]),
    q(req, `SELECT pp.*, ip.name AS plan_name, i.name AS insurer_name
            FROM patient_policies pp
            JOIN insurance_plans ip ON ip.id = pp.plan_id
            JOIN insurers i ON i.id = ip.insurer_id
            WHERE pp.organization_id = $1 AND pp.patient_id = $2`, [org, id])
  ]);
  const clinical = can(req, 'emr.read');
  res.json({
    patient: rows[0],
    contacts: contacts.rows,
    allergies: clinical ? allergies.rows : [],
    conditions: clinical ? conditions.rows : [],
    surgeries: clinical ? surgeries.rows : [],
    family: clinical ? family.rows : [],
    documents: documents.rows,
    consents: consents.rows,
    policies: policies.rows
  });
}));

router.get('/:id/timeline', requirePermission('patients.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org, req.params.id];
  const own = patientClause(req, 'p.id', params);
  const allowed = await q(req, `SELECT p.id FROM patients p WHERE p.organization_id = $1 AND p.id = $2 ${own}`, params);
  if (!allowed.rowCount) throw new HttpError(404, 'Patient not found.');
  const { rows } = await q(
    req,
    `SELECT * FROM (
       SELECT 'appointment' AS kind, a.id, a.starts_at AS at, a.status AS detail, COALESCE(a.reason, a.visit_type) AS title
       FROM appointments a WHERE a.organization_id = $1 AND a.patient_id = $2
       UNION ALL
       SELECT 'encounter', e.id, e.created_at, COALESCE(e.diagnosis, 'Consultation'), COALESCE(e.assessment, e.subjective, 'Clinical note')
       FROM encounters e WHERE e.organization_id = $1 AND e.patient_id = $2
       UNION ALL
       SELECT 'lab', l.id, l.ordered_at, l.status, 'Laboratory order'
       FROM lab_orders l WHERE l.organization_id = $1 AND l.patient_id = $2
       UNION ALL
       SELECT 'invoice', i.id, i.issued_at, i.status, i.number
       FROM invoices i WHERE i.organization_id = $1 AND i.patient_id = $2
     ) events
     ORDER BY at DESC
     LIMIT 80`,
    [org, req.params.id]
  );
  const events = rows.filter((event) => {
    if (event.kind === 'encounter') return can(req, 'emr.read');
    if (event.kind === 'lab') return can(req, 'lab.read');
    if (event.kind === 'appointment') return can(req, 'appointments.read');
    if (event.kind === 'invoice') return can(req, 'billing.read');
    return true;
  });
  res.json({ events });
}));

router.patch('/:id', requirePermission('patients.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = req.body || {};
  const fields = {
    first_name: body.firstName,
    last_name: body.lastName,
    dob: body.dob,
    sex: body.sex,
    blood_group: body.bloodGroup,
    phone: body.phone,
    email: body.email,
    address: body.address,
    city: body.city,
    national_id: body.nationalId,
    nationality: body.nationality,
    notes: body.notes,
    photo_url: body.photoUrl,
    clinic_id: body.clinicId
  };
  const sets = [];
  const params = [org, req.params.id];
  for (const [column, value] of Object.entries(fields)) {
    if (value !== undefined) {
      if (column === 'photo_url' && value && String(value).length > 250000) {
        throw new HttpError(400, 'Photograph is too large.');
      }
      params.push(value || null);
      sets.push(`${column} = $${params.length}`);
    }
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to update.');
  if (body.clinicId) assertClinic(req, body.clinicId);
  const { rows } = await q(
    req,
    `UPDATE patients SET ${sets.join(', ')} WHERE organization_id = $1 AND id = $2 RETURNING *`,
    params
  );
  if (!rows[0]) throw new HttpError(404, 'Patient not found.');
  await tx(req, async (client) => {
    await audit(client, req, 'patient.updated', 'patients', rows[0].id, { fields: Object.keys(fields).filter((key) => fields[key] !== undefined) });
  });
  res.json({ patient: rows[0] });
}));

router.post('/:id/policies', requirePermission('patients.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.insurerName || !req.body?.policyNumber) throw new HttpError(400, 'Provider and policy number are required.');
  await tx(req, async (client) => {
    const exists = await client.query(`SELECT id FROM patients WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
    if (!exists.rowCount) throw new HttpError(404, 'Patient not found.');
    await attachPolicy(client, org, req.params.id, req.body);
    await audit(client, req, 'patient.policy_added', 'patients', req.params.id);
  });
  res.status(201).json({ ok: true });
}));

function chartRouter(table, columns, permission = 'patients.write') {
  router.post(`/:id/${table}`, requirePermission(permission), asyncRoute(async (req, res) => {
    const org = requireOrg(req);
    if (table === 'patient_documents' && ['xray', 'report', 'imaging', 'lab', 'clinical'].includes(String(req.body?.category || '').toLowerCase()) && !can(req, 'emr.write')) {
      throw new HttpError(403, 'Clinical files need a clinical role.');
    }
    const values = columns.map((column) => req.body?.[column] ?? null);
    if (columns.includes('name') && !req.body?.name && !req.body?.substance && !req.body?.procedure_name && !req.body?.condition && !req.body?.title && !req.body?.consent_type) {
      throw new HttpError(400, 'A name or description is required.');
    }
    const placeholders = columns.map((_, index) => `$${index + 3}`).join(', ');
    const { rows } = await q(
      req,
      `INSERT INTO ${table} (organization_id, patient_id, ${columns.join(', ')})
       VALUES ($1, $2, ${placeholders}) RETURNING *`,
      [org, req.params.id, ...values]
    );
    res.status(201).json({ item: rows[0] });
  }));
}

chartRouter('allergies', ['substance', 'reaction', 'severity'], 'emr.write');
chartRouter('conditions', ['name', 'status', 'diagnosed_on', 'notes'], 'emr.write');
chartRouter('surgeries', ['procedure_name', 'performed_on', 'facility', 'notes'], 'emr.write');
chartRouter('family_histories', ['relation', 'condition', 'notes'], 'emr.write');
chartRouter('emergency_contacts', ['name', 'relationship', 'phone']);
chartRouter('patient_documents', ['title', 'category', 'file_url']);
chartRouter('consents', ['consent_type', 'granted', 'notes']);

export default router;
