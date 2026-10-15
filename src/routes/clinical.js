import { Router } from 'express';
import { q, tx } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { requireAny, requireAuth, requirePermission } from '../auth.js';
import { assertClinic, audit, clinicClause, notify, patientClause, requireOrg } from '../scope.js';

const router = Router();
router.use(requireAuth);

router.get('/encounters/prepare', requirePermission('emr.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let doctorSql = '';
  if (req.user.roleKey === 'doctor') {
    params.push(req.user.id);
    doctorSql = ` AND a.doctor_id = $${params.length}`;
  }
  params.push(req.clinicId || null);
  const clinicParam = params.length;
  const queue = await q(
    req,
    `SELECT a.id, a.patient_id, a.doctor_id, a.token_number, a.queue_status, a.status, a.starts_at,
            a.reason, a.appointment_type,
            p.first_name, p.last_name, p.mrn,
            u.full_name AS doctor_name,
            (
              SELECT e.id FROM encounters e
              WHERE e.appointment_id = a.id AND e.note_status = 'draft'
              ORDER BY e.created_at DESC LIMIT 1
            ) AS draft_id
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users u ON u.id = a.doctor_id
     WHERE a.organization_id = $1
       AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
       AND a.status IN ('checked_in', 'in_consult', 'confirmed', 'scheduled')
       AND ($clinic::uuid IS NULL OR a.clinic_id = $clinic)
       ${doctorSql}
     ORDER BY a.token_number NULLS LAST, a.starts_at`.replaceAll('$clinic', `$${clinicParam}`),
    params
  );
  const tests = await q(req, `SELECT id, code, name, sample_type, price::float AS price FROM lab_tests WHERE organization_id = $1 AND active ORDER BY name`, [org]);
  const medicines = await q(req, `SELECT id, name, generic_name, strength, form FROM medicines WHERE organization_id = $1 AND active ORDER BY name`, [org]);
  const service = await q(
    req,
    `SELECT s.id, s.name, COALESCE(sp.price, s.base_price)::float AS price
     FROM services s
     LEFT JOIN service_prices sp ON sp.service_id = s.id AND sp.clinic_id = $2
     WHERE s.organization_id = $1 AND s.active AND s.category = 'consultation'
     ORDER BY CASE WHEN lower(s.name) = 'general consultation' THEN 0 ELSE 1 END, s.name
     LIMIT 1`,
    [org, req.clinicId || null]
  );
  const tax = await q(req, `SELECT rate::float AS rate FROM tax_codes WHERE organization_id = $1 AND is_default AND active LIMIT 1`, [org]);
  res.json({
    queue: queue.rows,
    tests: tests.rows,
    medicines: medicines.rows,
    consultation: service.rows[0] || null,
    taxRate: tax.rows[0] ? tax.rows[0].rate : 0
  });
}));

router.get('/encounters', requirePermission('emr.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let extra = '';
  if (req.query.patientId) {
    params.push(req.query.patientId);
    extra += ` AND e.patient_id = $${params.length}`;
  }
  extra += patientClause(req, 'e.patient_id', params);
  const { rows } = await q(
    req,
    `SELECT e.*, p.first_name, p.last_name, p.mrn, u.full_name AS doctor_name
     FROM encounters e
     JOIN patients p ON p.id = e.patient_id
     LEFT JOIN users u ON u.id = e.doctor_id
     WHERE e.organization_id = $1 ${extra}
     ORDER BY e.created_at DESC LIMIT 80`,
    params
  );
  res.json({ encounters: rows });
}));

router.post('/encounters', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = req.body || {};
  if (!body.patientId) throw new HttpError(400, 'Choose a patient.');
  const clinicId = body.clinicId || req.clinicId;
  assertClinic(req, clinicId);
  const saved = await tx(req, async (client) => {
    const sign = body.sign !== false;
    const encounter = await client.query(
      `INSERT INTO encounters (
         organization_id, clinic_id, patient_id, doctor_id, appointment_id,
         subjective, objective, assessment, plan, symptoms, diagnosis, treatment_plan, procedure_note, follow_up_on,
         note_status, signed_at, signed_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        org, clinicId || null, body.patientId, body.doctorId || req.user.id, body.appointmentId || null,
        body.subjective || null, body.objective || null, body.assessment || null, body.plan || null,
        body.symptoms || null, body.diagnosis || null, body.treatmentPlan || null, body.procedureNote || null, body.followUpOn || null,
        sign ? 'signed' : 'draft', sign ? new Date() : null, sign ? req.user.id : null
      ]
    );
    const vitals = body.vitals || {};
    if (Object.values(vitals).some((value) => value !== '' && value != null)) {
      await client.query(
        `INSERT INTO vitals (
           organization_id, encounter_id, patient_id, systolic, diastolic, pulse, temperature_c,
           spo2, respiratory_rate, weight_kg, height_cm
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          org, encounter.rows[0].id, body.patientId,
          num(vitals.systolic), num(vitals.diastolic), num(vitals.pulse), num(vitals.temperature),
          num(vitals.spo2), num(vitals.respiratoryRate), num(vitals.weight), num(vitals.height)
        ]
      );
    }
    if (body.appointmentId && sign) {
      await client.query(
        `UPDATE appointments SET status = 'completed', queue_status = 'done'
         WHERE id = $1 AND organization_id = $2`,
        [body.appointmentId, org]
      );
    } else if (body.appointmentId) {
      await client.query(
        `UPDATE appointments SET status = 'in_consult', queue_status = 'called'
         WHERE id = $1 AND organization_id = $2 AND status IN ('scheduled', 'confirmed', 'checked_in')`,
        [body.appointmentId, org]
      );
    }
    if (body.referralTo) {
      await client.query(
        `INSERT INTO referrals (organization_id, encounter_id, patient_id, referred_to, reason)
         VALUES ($1, $2, $3, $4, $5)`,
        [org, encounter.rows[0].id, body.patientId, body.referralTo, body.referralReason || null]
      );
    }
    if (body.certificate) {
      await client.query(
        `INSERT INTO medical_certificates (organization_id, encounter_id, patient_id, summary)
         VALUES ($1, $2, $3, $4)`,
        [org, encounter.rows[0].id, body.patientId, body.certificate]
      );
    }
    await audit(client, req, 'encounter.created', 'encounters', encounter.rows[0].id);
    return encounter.rows[0];
  });
  res.status(201).json({ encounter: saved });
}));

router.patch('/encounters/:id', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const current = await q(req, `SELECT note_status FROM encounters WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Note not found.');
  if (current.rows[0].note_status !== 'draft') throw new HttpError(400, 'A signed note can only be changed by an amendment.');
  const body = req.body || {};
  const { rows } = await q(
    req,
    `UPDATE encounters
     SET subjective = COALESCE($3, subjective), objective = COALESCE($4, objective), assessment = COALESCE($5, assessment),
         plan = COALESCE($6, plan), symptoms = COALESCE($7, symptoms), diagnosis = COALESCE($8, diagnosis),
         treatment_plan = COALESCE($9, treatment_plan), procedure_note = COALESCE($10, procedure_note),
         follow_up_on = COALESCE($11::date, follow_up_on)
     WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, body.subjective, body.objective, body.assessment, body.plan, body.symptoms, body.diagnosis, body.treatmentPlan, body.procedureNote, body.followUpOn || null]
  );
  res.json({ encounter: rows[0] });
}));

router.post('/encounters/:id/sign', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `UPDATE encounters SET note_status = 'signed', signed_at = now(), signed_by = $3
     WHERE organization_id = $1 AND id = $2 AND note_status = 'draft' RETURNING *`,
    [org, req.params.id, req.user.id]
  );
  if (!rows[0]) throw new HttpError(400, 'Only a draft can be signed.');
  if (rows[0].appointment_id && req.body?.completeVisit !== false) {
    await q(req, `UPDATE appointments SET status = 'completed', queue_status = 'done' WHERE organization_id = $1 AND id = $2`, [org, rows[0].appointment_id]);
  }
  await tx(req, async (client) => { await audit(client, req, 'encounter.signed', 'encounters', rows[0].id); });
  res.json({ encounter: rows[0] });
}));

router.post('/encounters/:id/complete', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const current = await q(req, `SELECT id, note_status, appointment_id FROM encounters WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Note not found.');
  if (current.rows[0].note_status === 'draft') throw new HttpError(400, 'Finalize the note before completing the visit.');
  let appointment = null;
  if (current.rows[0].appointment_id) {
    const updated = await q(
      req,
      `UPDATE appointments SET status = 'completed', queue_status = 'done'
       WHERE organization_id = $1 AND id = $2
       RETURNING id, status, queue_status`,
      [org, current.rows[0].appointment_id]
    );
    appointment = updated.rows[0] || null;
  }
  await tx(req, async (client) => { await audit(client, req, 'encounter.completed', 'encounters', current.rows[0].id); });
  res.json({ encounterId: current.rows[0].id, appointment });
}));

router.post('/encounters/:id/amend', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'An amendment needs a reason.');
  const saved = await tx(req, async (client) => {
    const current = await client.query(`SELECT * FROM encounters WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
    if (!current.rowCount) throw new HttpError(404, 'Note not found.');
    if (current.rows[0].note_status === 'draft') throw new HttpError(400, 'Sign the draft before amending it.');
    const previous = current.rows[0];
    await client.query(
      `INSERT INTO note_amendments (organization_id, encounter_id, reason, previous, amended_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [org, req.params.id, reason, JSON.stringify({
        subjective: previous.subjective, objective: previous.objective, assessment: previous.assessment,
        plan: previous.plan, diagnosis: previous.diagnosis, treatment_plan: previous.treatment_plan, procedure_note: previous.procedure_note
      }), req.user.id]
    );
    const body = req.body || {};
    const updated = await client.query(
      `UPDATE encounters
       SET subjective = COALESCE($3, subjective), objective = COALESCE($4, objective), assessment = COALESCE($5, assessment),
           plan = COALESCE($6, plan), diagnosis = COALESCE($7, diagnosis), treatment_plan = COALESCE($8, treatment_plan),
           procedure_note = COALESCE($9, procedure_note), note_status = 'amended'
       WHERE organization_id = $1 AND id = $2 RETURNING *`,
      [org, req.params.id, body.subjective || null, body.objective || null, body.assessment || null, body.plan || null, body.diagnosis || null, body.treatmentPlan || null, body.procedureNote || null]
    );
    await audit(client, req, 'encounter.amended', 'encounters', req.params.id, { reason });
    return updated.rows[0];
  });
  res.json({ encounter: saved });
}));

router.post('/vitals', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.patientId) throw new HttpError(400, 'Choose a patient.');
  const vitals = req.body;
  const { rows } = await q(
    req,
    `INSERT INTO vitals (
       organization_id, encounter_id, patient_id, systolic, diastolic, pulse, temperature_c, spo2, respiratory_rate, weight_kg, height_cm
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [org, vitals.encounterId || null, vitals.patientId, num(vitals.systolic), num(vitals.diastolic), num(vitals.pulse), num(vitals.temperature), num(vitals.spo2), num(vitals.respiratoryRate), num(vitals.weight), num(vitals.height)]
  );
  res.status(201).json({ vital: rows[0] });
}));

router.post('/follow-ups', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.patientId || !req.body?.scheduledOn) throw new HttpError(400, 'A follow-up needs a patient and a date.');
  const { rows } = await q(
    req,
    `INSERT INTO follow_ups (organization_id, patient_id, encounter_id, scheduled_on, follow_type, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, to_char(scheduled_on, 'YYYY-MM-DD') AS scheduled_on, follow_type, notes, status`,
    [org, req.body.patientId, req.body.encounterId || null, req.body.scheduledOn, req.body.followType || 'review', req.body.notes || null]
  );
  res.status(201).json({ followUp: rows[0] });
}));

router.post('/treatment-plans', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.patientId || !req.body?.title || !req.body?.plan) throw new HttpError(400, 'A treatment plan needs a title and the plan.');
  const { rows } = await q(
    req,
    `INSERT INTO treatment_plans (organization_id, patient_id, encounter_id, title, plan) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org, req.body.patientId, req.body.encounterId || null, req.body.title, req.body.plan]
  );
  res.status(201).json({ plan: rows[0] });
}));

router.post('/referrals', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.patientId || !req.body?.referredTo) throw new HttpError(400, 'Name the provider this patient is referred to.');
  const urgency = ['routine', 'urgent', 'emergency'].includes(req.body.urgency) ? req.body.urgency : 'routine';
  const { rows } = await q(
    req,
    `INSERT INTO referrals (organization_id, patient_id, encounter_id, referred_to, specialty, urgency, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [org, req.body.patientId, req.body.encounterId || null, req.body.referredTo, req.body.specialty || null, urgency, req.body.reason || null]
  );
  res.status(201).json({ referral: rows[0] });
}));

router.get('/prescriptions', requirePermission('prescriptions.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let extra = patientClause(req, 'pr.patient_id', params);
  if (req.query.patientId) {
    params.push(req.query.patientId);
    extra += ` AND pr.patient_id = $${params.length}`;
  }
  const { rows } = await q(
    req,
    `SELECT pr.*, p.first_name, p.last_name, p.mrn, u.full_name AS doctor_name,
            COALESCE(json_agg(json_build_object(
              'id', pi.id, 'medicineName', pi.medicine_name, 'genericName', pi.generic_name,
              'dosage', pi.dosage, 'route', pi.route, 'frequency', pi.frequency, 'duration', pi.duration, 'refills', pi.refills, 'instructions', pi.instructions
            )) FILTER (WHERE pi.id IS NOT NULL), '[]') AS items
     FROM prescriptions pr
     JOIN patients p ON p.id = pr.patient_id
     LEFT JOIN users u ON u.id = pr.doctor_id
     LEFT JOIN prescription_items pi ON pi.prescription_id = pr.id
     WHERE pr.organization_id = $1 ${extra}
     GROUP BY pr.id, p.id, u.id
     ORDER BY pr.created_at DESC LIMIT 80`,
    params
  );
  res.json({ prescriptions: rows });
}));

router.post('/prescriptions', requirePermission('prescriptions.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const items = Array.isArray(req.body?.items) ? req.body.items.filter((item) => item.medicineName) : [];
  if (!req.body?.patientId || !items.length) throw new HttpError(400, 'A patient and at least one medicine are required.');
  const saved = await tx(req, async (client) => {
    const prescription = await client.query(
      `INSERT INTO prescriptions (organization_id, encounter_id, patient_id, doctor_id, notes)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [org, req.body.encounterId || null, req.body.patientId, req.user.id, req.body.notes || null]
    );
    for (const item of items) {
      await client.query(
        `INSERT INTO prescription_items (organization_id, prescription_id, medicine_name, generic_name, dosage, route, frequency, duration, refills, instructions)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [org, prescription.rows[0].id, item.medicineName, item.genericName || null, item.dosage || null, item.route || null, item.frequency || null, item.duration || null, Number(item.refills || 0), item.instructions || null]
      );
    }
    await notify(client, {
      organizationId: org,
      patientId: req.body.patientId,
      title: 'New prescription',
      body: `${items.length} medicine${items.length === 1 ? '' : 's'} prescribed.`,
      triggerKey: 'prescription.created',
      channels: ['in_app', 'sms', 'email']
    });
    await audit(client, req, 'prescription.created', 'prescriptions', prescription.rows[0].id);
    return prescription.rows[0];
  });
  res.status(201).json({ prescription: saved });
}));

router.get('/lab/tests', requirePermission('lab.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(req, `SELECT * FROM lab_tests WHERE organization_id = $1 AND active = true ORDER BY name`, [org]);
  res.json({ tests: rows });
}));

router.post('/lab/tests', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  if (!req.body?.name || !req.body?.code) throw new HttpError(400, 'Test name and code are required.');
  const { rows } = await q(
    req,
    `INSERT INTO lab_tests (organization_id, code, name, sample_type, price, unit, ref_low, ref_high, ref_text, turnaround_hours)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [org, req.body.code, req.body.name, req.body.sampleType || null, Number(req.body.price || 0), req.body.unit || null, num(req.body.refLow), num(req.body.refHigh), req.body.refText || null, Number(req.body.turnaroundHours || 24)]
  );
  res.status(201).json({ test: rows[0] });
}));

router.get('/lab/orders', requirePermission('lab.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  const own = patientClause(req, 'o.patient_id', params);
  const clinic = clinicClause(req, 'o.clinic_id', params);
  const { rows } = await q(
    req,
    `${labOrdersSql(`o.organization_id = $1 ${own} ${clinic}`)} ORDER BY o.ordered_at DESC LIMIT 80`,
    params
  );
  res.json({ orders: rows });
}));

router.post('/lab/orders', requireAny('lab.write', 'emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const testIds = Array.isArray(req.body?.testIds) ? req.body.testIds : [];
  if (!req.body?.patientId || !testIds.length) throw new HttpError(400, 'Choose a patient and at least one test.');
  const clinicId = req.body.clinicId || req.clinicId;
  assertClinic(req, clinicId);
  const order = await tx(req, async (client) => {
    const created = await client.query(
      `INSERT INTO lab_orders (organization_id, clinic_id, patient_id, doctor_id, encounter_id, priority, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [org, clinicId || null, req.body.patientId, req.body.doctorId || req.user.id, req.body.encounterId || null, req.body.priority === 'urgent' ? 'urgent' : 'routine', req.body.notes || null]
    );
    for (const testId of testIds) {
      await client.query(
        `INSERT INTO lab_order_items (organization_id, lab_order_id, lab_test_id) VALUES ($1, $2, $3)`,
        [org, created.rows[0].id, testId]
      );
    }
    await audit(client, req, 'lab.ordered', 'lab_orders', created.rows[0].id);
    return created.rows[0];
  });
  res.status(201).json({ order });
}));

router.post('/lab/orders/:id/results', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const approve = Boolean(req.body?.approve);
  await tx(req, async (client) => {
    for (const item of items) {
      const value = item.resultValue == null ? null : String(item.resultValue);
      let flag = null;
      if (value && item.refLow != null && item.refHigh != null && !Number.isNaN(Number(value))) {
        const numeric = Number(value);
        flag = numeric < Number(item.refLow) ? 'low' : numeric > Number(item.refHigh) ? 'high' : 'normal';
      }
      const critical = Boolean(item.critical);
      await client.query(
        `UPDATE lab_order_items
         SET result_value = $3, result_unit = COALESCE($4, result_unit), flag = $5, remarks = $6,
             status = $7, entered_by = $8, approved_by = $9, resulted_at = now(), critical = $10
         WHERE organization_id = $1 AND id = $2`,
        [org, item.id, value, item.resultUnit || null, flag, item.remarks || null, approve ? 'approved' : 'resulted', req.user.id, approve ? req.user.id : null, critical]
      );
    }
    const pending = await client.query(
      `SELECT count(*)::int AS n FROM lab_order_items WHERE lab_order_id = $1 AND organization_id = $2 AND result_value IS NULL`,
      [req.params.id, org]
    );
    const status = pending.rows[0].n === 0 ? (approve ? 'approved' : 'resulted') : 'collected';
    const order = await client.query(
      `UPDATE lab_orders SET status = $3 WHERE id = $1 AND organization_id = $2 RETURNING patient_id, doctor_id`,
      [req.params.id, org, status]
    );
    if (!order.rowCount) throw new HttpError(404, 'Lab order not found.');
    if (pending.rows[0].n === 0) {
      await notify(client, {
        organizationId: org,
        patientId: order.rows[0].patient_id,
        title: 'Lab results ready',
        body: approve ? 'A clinician approved your laboratory report.' : 'Laboratory results have been entered.',
        triggerKey: 'lab.resulted',
        channels: ['in_app', 'sms', 'email']
      });
    }
    const critical = await client.query(
      `SELECT t.name FROM lab_order_items i JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE i.lab_order_id = $1 AND i.critical = true AND i.acknowledged_at IS NULL`,
      [req.params.id]
    );
    if (critical.rowCount && order.rows[0].doctor_id) {
      await notify(client, {
        organizationId: org,
        userId: order.rows[0].doctor_id,
        title: 'Critical lab result',
        body: `${critical.rows.map((row) => row.name).join(', ')} is outside the reference range.`,
        triggerKey: 'lab.critical',
        channels: ['in_app']
      });
    }
    await audit(client, req, 'lab.resulted', 'lab_orders', req.params.id);
  });
  res.json({ ok: true });
}));

router.post('/lab/orders/:id/receive', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const order = await tx(req, async (client) => {
    const updated = await client.query(
      `UPDATE lab_orders SET received_at = now(), status = 'collected'
       WHERE organization_id = $1 AND id = $2 AND status = 'ordered' AND received_at IS NULL
       RETURNING id`,
      [org, req.params.id]
    );
    if (!updated.rowCount) throw new HttpError(400, 'The laboratory can only receive an order that is still waiting.');
    await client.query(
      `UPDATE lab_order_items
       SET specimen_status = 'received', collected_at = COALESCE(collected_at, now()), status = 'collected'
       WHERE organization_id = $1 AND lab_order_id = $2`,
      [org, req.params.id]
    );
    await audit(client, req, 'lab.received', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/perform', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const order = await tx(req, async (client) => {
    const updated = await client.query(
      `UPDATE lab_orders SET performed_at = now()
       WHERE organization_id = $1 AND id = $2 AND received_at IS NOT NULL AND performed_at IS NULL
       RETURNING id`,
      [org, req.params.id]
    );
    if (!updated.rowCount) throw new HttpError(400, 'Receive the order before performing the test.');
    await audit(client, req, 'lab.performed', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/record', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const order = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT id, performed_at, uploaded_at FROM lab_orders WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Lab order not found.');
    if (!current.rows[0].performed_at) throw new HttpError(400, 'Perform the test before recording a result.');
    if (current.rows[0].uploaded_at) throw new HttpError(400, 'Uploaded results stay as they were released.');
    const stored = await client.query(
      `SELECT i.id, t.unit, t.ref_low, t.ref_high, t.ref_text
       FROM lab_order_items i JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE i.organization_id = $1 AND i.lab_order_id = $2`,
      [org, req.params.id]
    );
    if (!stored.rowCount) throw new HttpError(400, 'This order has no tests.');
    for (const row of stored.rows) {
      const item = items.find((entry) => entry.id === row.id);
      if (!item) throw new HttpError(400, 'Record a result for every test on the order.');
      const value = String(item.resultValue ?? '').trim();
      const unit = String(item.resultUnit || row.unit || '').trim();
      if (!value) throw new HttpError(400, 'Each result needs a value.');
      if (!unit) throw new HttpError(400, 'Each result needs a unit of measurement.');
      const low = item.refLow == null || item.refLow === '' ? num(row.ref_low) : num(item.refLow);
      const high = item.refHigh == null || item.refHigh === '' ? num(row.ref_high) : num(item.refHigh);
      const text = String(item.refText || row.ref_text || '').trim() || (low != null && high != null ? `${low}–${high} ${unit}`.trim() : null);
      await client.query(
        `UPDATE lab_order_items
         SET result_value = $3, result_unit = $4, ref_low_used = $5, ref_high_used = $6, ref_text_used = $7, flag = NULL, critical = false
         WHERE organization_id = $1 AND id = $2`,
        [org, row.id, value, unit, low, high, text]
      );
    }
    await audit(client, req, 'lab.recorded', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/flag', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const allowed = new Set(['normal', 'abnormal', 'critical']);
  const order = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT uploaded_at FROM lab_orders WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Lab order not found.');
    if (current.rows[0].uploaded_at) throw new HttpError(400, 'Uploaded results stay as they were released.');
    const stored = await client.query(
      `SELECT id, result_value, ref_low_used, ref_high_used FROM lab_order_items WHERE organization_id = $1 AND lab_order_id = $2`,
      [org, req.params.id]
    );
    for (const row of stored.rows) {
      if (!row.result_value) throw new HttpError(400, 'Record the result before flagging it.');
      const item = items.find((entry) => entry.id === row.id);
      const flag = item?.flag;
      if (!allowed.has(flag)) throw new HttpError(400, 'Flag the result as normal, abnormal, or critical.');
      const value = Number(row.result_value);
      const ranged = row.ref_low_used != null && row.ref_high_used != null && Number.isFinite(value);
      if (ranged && flag === 'normal' && (value < Number(row.ref_low_used) || value > Number(row.ref_high_used))) {
        throw new HttpError(400, 'That value is outside the reference range. Flag it abnormal or critical.');
      }
      await client.query(
        `UPDATE lab_order_items SET flag = $3, critical = $4 WHERE organization_id = $1 AND id = $2`,
        [org, row.id, flag, flag === 'critical']
      );
    }
    await audit(client, req, 'lab.flagged', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/upload', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const saved = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT doctor_id, uploaded_at FROM lab_orders WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Lab order not found.');
    if (current.rows[0].uploaded_at) throw new HttpError(400, 'These results are already uploaded.');
    if (!current.rows[0].doctor_id) throw new HttpError(400, 'This order has no ordering doctor to notify.');
    const stored = await client.query(
      `SELECT i.result_value, i.result_unit, i.flag, i.ref_text_used, i.critical, t.name
       FROM lab_order_items i JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE i.organization_id = $1 AND i.lab_order_id = $2`,
      [org, req.params.id]
    );
    if (stored.rows.some((row) => !row.result_value || !['normal', 'abnormal', 'critical'].includes(row.flag))) {
      throw new HttpError(400, 'Flag every result before uploading.');
    }
    await client.query(
      `UPDATE lab_order_items SET status = 'resulted', resulted_at = now(), entered_by = $3
       WHERE organization_id = $1 AND lab_order_id = $2`,
      [org, req.params.id, req.user.id]
    );
    await client.query(
      `UPDATE lab_orders SET status = 'resulted', uploaded_at = now() WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    const body = stored.rows.map((row) => `${row.name} ${row.result_value} ${row.result_unit || ''} (${row.flag}). Reference ${row.ref_text_used || 'not recorded'}.`.replace(/\s+/g, ' ').trim()).join(' ');
    const doctor = await client.query(`SELECT full_name FROM users WHERE id = $1`, [current.rows[0].doctor_id]);
    await notify(client, {
      organizationId: org,
      userId: current.rows[0].doctor_id,
      title: 'Lab results ready',
      body,
      triggerKey: 'lab.resulted',
      channels: ['in_app']
    });
    const critical = stored.rows.filter((row) => row.critical).map((row) => row.name);
    if (critical.length) {
      await notify(client, {
        organizationId: org,
        userId: current.rows[0].doctor_id,
        title: 'Critical lab result',
        body: `${critical.join(', ')} needs immediate review.`,
        triggerKey: 'lab.critical',
        channels: ['in_app']
      });
    }
    await audit(client, req, 'lab.uploaded', 'lab_orders', req.params.id);
    return {
      order: await presentLabOrder(client, org, req.params.id),
      notice: { doctorName: doctor.rows[0]?.full_name || 'the ordering doctor', body, critical: critical.length > 0 }
    };
  });
  res.json(saved);
}));

router.post('/lab/orders/:id/review', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const order = await tx(req, async (client) => {
    const updated = await client.query(
      `UPDATE lab_orders SET reviewed_at = now(), reviewed_by = $3
       WHERE organization_id = $1 AND id = $2 AND uploaded_at IS NOT NULL AND reviewed_at IS NULL
       RETURNING id`,
      [org, req.params.id, req.user.id]
    );
    if (!updated.rowCount) throw new HttpError(400, 'Upload the results before the doctor reviews them.');
    await client.query(
      `UPDATE lab_order_items SET acknowledged_at = now(), acknowledged_by = $3
       WHERE organization_id = $1 AND lab_order_id = $2 AND critical = true AND acknowledged_at IS NULL`,
      [org, req.params.id, req.user.id]
    );
    await audit(client, req, 'lab.reviewed', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/chart', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const order = await tx(req, async (client) => {
    const updated = await client.query(
      `UPDATE lab_orders SET charted_at = now()
       WHERE organization_id = $1 AND id = $2 AND reviewed_at IS NOT NULL AND charted_at IS NULL
       RETURNING id`,
      [org, req.params.id]
    );
    if (!updated.rowCount) throw new HttpError(400, 'Review the result before adding it to the chart.');
    await audit(client, req, 'lab.charted', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/discuss', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const discussion = String(req.body?.note || '').trim();
  if (discussion.length < 3) throw new HttpError(400, 'Write what was discussed with the patient.');
  const order = await tx(req, async (client) => {
    const updated = await client.query(
      `UPDATE lab_orders SET discussion = $3, discussed_at = now()
       WHERE organization_id = $1 AND id = $2 AND charted_at IS NOT NULL AND discussed_at IS NULL
       RETURNING id`,
      [org, req.params.id, discussion]
    );
    if (!updated.rowCount) throw new HttpError(400, 'Add the result to the chart before the discussion.');
    await audit(client, req, 'lab.discussed', 'lab_orders', req.params.id);
    return presentLabOrder(client, org, req.params.id);
  });
  res.json({ order });
}));

router.post('/lab/orders/:id/soap', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const saved = await tx(req, async (client) => {
    const current = await client.query(
      `SELECT * FROM lab_orders WHERE organization_id = $1 AND id = $2`,
      [org, req.params.id]
    );
    if (!current.rowCount) throw new HttpError(404, 'Lab order not found.');
    if (!current.rows[0].discussed_at) throw new HttpError(400, 'Record the discussion before adding the result to the note.');
    if (current.rows[0].soap_integrated_at) throw new HttpError(400, 'This result is already on the visit note.');
    if (!current.rows[0].encounter_id) throw new HttpError(400, 'Link this order to a visit before adding it to a SOAP note.');
    const items = await client.query(
      `SELECT i.result_value, i.result_unit, i.flag, i.ref_text_used, t.name
       FROM lab_order_items i JOIN lab_tests t ON t.id = i.lab_test_id
       WHERE i.organization_id = $1 AND i.lab_order_id = $2`,
      [org, req.params.id]
    );
    const line = `Lab: ${items.rows.map((row) => `${row.name} ${row.result_value} ${row.result_unit || ''} (${row.flag}). Reference ${row.ref_text_used || 'not recorded'}.`.replace(/\s+/g, ' ').trim()).join(' ')}`;
    const note = await client.query(`SELECT * FROM encounters WHERE organization_id = $1 AND id = $2 AND patient_id = $3`, [org, current.rows[0].encounter_id, current.rows[0].patient_id]);
    if (!note.rowCount) throw new HttpError(404, 'Visit note not found.');
    const previous = note.rows[0];
    const plan = [previous.plan, line].filter(Boolean).join('\n\n');
    if (previous.note_status !== 'draft') {
      await client.query(
        `INSERT INTO note_amendments (organization_id, encounter_id, reason, previous, amended_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [org, previous.id, 'Laboratory result added to the visit note.', JSON.stringify({
          subjective: previous.subjective, objective: previous.objective, assessment: previous.assessment,
          plan: previous.plan, diagnosis: previous.diagnosis, treatment_plan: previous.treatment_plan, procedure_note: previous.procedure_note
        }), req.user.id]
      );
    }
    await client.query(
      `UPDATE encounters SET plan = $3, note_status = CASE WHEN note_status = 'draft' THEN note_status ELSE 'amended' END
       WHERE organization_id = $1 AND id = $2`,
      [org, previous.id, plan]
    );
    await client.query(`UPDATE lab_orders SET soap_integrated_at = now() WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
    await audit(client, req, 'lab.soap', 'lab_orders', req.params.id, { encounterId: previous.id });
    return { order: await presentLabOrder(client, org, req.params.id), plan };
  });
  res.json(saved);
}));

router.post('/lab/orders/:id/authorize', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `UPDATE lab_orders SET authorized_at = now() WHERE organization_id = $1 AND id = $2 AND status = 'ordered' RETURNING id`,
    [org, req.params.id]
  );
  if (!rows[0]) throw new HttpError(400, 'Only an open order can be authorized.');
  res.json({ ok: true });
}));

router.post('/lab/orders/:id/cancel', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) throw new HttpError(400, 'A cancellation needs a reason.');
  const { rows } = await q(
    req,
    `UPDATE lab_orders SET status = 'cancelled', cancel_reason = $3
     WHERE organization_id = $1 AND id = $2 AND status IN ('ordered', 'collected') RETURNING id`,
    [org, req.params.id, reason]
  );
  if (!rows[0]) throw new HttpError(400, 'Resulted orders stay on the chart. Cancel is only for orders still in process.');
  res.json({ ok: true });
}));

router.post('/lab/orders/:id/specimen', requirePermission('lab.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const status = ['labeled', 'collected', 'received', 'rejected'].includes(req.body?.status) ? req.body.status : 'collected';
  if (status === 'rejected' && !req.body?.reason) throw new HttpError(400, 'A rejected specimen needs a reason.');
  const { rows } = await q(
    req,
    `UPDATE lab_order_items
     SET specimen_status = $3, specimen_label = COALESCE($4, specimen_label),
         collected_at = CASE WHEN $3 IN ('collected', 'received') THEN now() ELSE collected_at END,
         remarks = CASE WHEN $3 = 'rejected' THEN $5 ELSE remarks END,
         status = CASE WHEN $3 = 'rejected' THEN status ELSE 'collected' END
     WHERE organization_id = $1 AND id = $2 RETURNING id`,
    [org, req.body?.itemId, status, req.body?.label || null, req.body?.reason || null]
  );
  if (!rows[0]) throw new HttpError(404, 'Lab item not found.');
  if (status === 'collected' || status === 'received') {
    await q(req, `UPDATE lab_orders SET status = 'collected' WHERE organization_id = $1 AND id = $2 AND status = 'ordered'`, [org, req.params.id]);
  }
  res.json({ ok: true });
}));

router.post('/lab/items/:id/acknowledge', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `UPDATE lab_order_items SET acknowledged_at = now(), acknowledged_by = $3
     WHERE organization_id = $1 AND id = $2 AND critical = true RETURNING id`,
    [org, req.params.id, req.user.id]
  );
  if (!rows[0]) throw new HttpError(400, 'Only a critical result can be acknowledged.');
  await tx(req, async (client) => { await audit(client, req, 'lab.critical_acknowledged', 'lab_order_items', rows[0].id); });
  res.json({ ok: true });
}));

router.get('/imaging', requirePermission('imaging.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  const own = patientClause(req, 'o.patient_id', params);
  const { rows } = await q(
    req,
    `SELECT o.*, p.first_name, p.last_name, p.mrn, d.full_name AS doctor_name
     FROM imaging_orders o
     JOIN patients p ON p.id = o.patient_id
     LEFT JOIN users d ON d.id = o.doctor_id
     WHERE o.organization_id = $1 ${own}
     ORDER BY o.ordered_at DESC LIMIT 80`,
    params
  );
  res.json({ orders: rows });
}));

router.post('/imaging', requirePermission('imaging.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const modalities = ['xray', 'ultrasound', 'ct', 'mri', 'other'];
  if (!req.body?.patientId || !req.body?.studyName) throw new HttpError(400, 'Patient and study name are required.');
  const modality = modalities.includes(req.body.modality) ? req.body.modality : 'other';
  const clinicId = req.body.clinicId || req.clinicId;
  assertClinic(req, clinicId);
  const { rows } = await q(
    req,
    `INSERT INTO imaging_orders (organization_id, clinic_id, patient_id, doctor_id, modality, study_name, clinical_info, attachment_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [org, clinicId || null, req.body.patientId, req.body.doctorId || req.user.id, modality, req.body.studyName, req.body.clinicalInfo || null, req.body.attachmentUrl || null]
  );
  res.status(201).json({ order: rows[0] });
}));

router.patch('/imaging/:id', requirePermission('imaging.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const status = ['ordered', 'acquired', 'reported', 'approved', 'cancelled'].includes(req.body?.status) ? req.body.status : 'reported';
  const { rows } = await q(
    req,
    `UPDATE imaging_orders
     SET report = COALESCE($3, report), status = $4, attachment_url = COALESCE($5, attachment_url),
         radiologist_id = $6, reported_at = CASE WHEN $4 IN ('reported', 'approved') THEN now() ELSE reported_at END
     WHERE organization_id = $1 AND id = $2 RETURNING *`,
    [org, req.params.id, req.body?.report || null, status, req.body?.attachmentUrl || null, req.user.id]
  );
  if (!rows[0]) throw new HttpError(404, 'Imaging order not found.');
  if (status === 'approved') {
    await tx(req, async (client) => {
      await notify(client, {
        organizationId: org,
        patientId: rows[0].patient_id,
        title: 'Imaging report ready',
        body: `${rows[0].study_name} has an approved report.`,
        triggerKey: 'imaging.approved',
        channels: ['in_app', 'email']
      });
    });
  }
  res.json({ order: rows[0] });
}));

router.post('/imaging/:id/verify', requirePermission('imaging.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `UPDATE imaging_orders SET verified_at = now(), status = CASE WHEN status = 'reported' THEN 'approved' ELSE status END
     WHERE organization_id = $1 AND id = $2 AND report IS NOT NULL RETURNING id`,
    [org, req.params.id]
  );
  if (!rows[0]) throw new HttpError(400, 'A report has to be on file before it can be verified.');
  res.json({ ok: true });
}));

router.post('/imaging/:id/review', requirePermission('emr.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `UPDATE imaging_orders SET reviewed_at = now(), reviewed_by = $3
     WHERE organization_id = $1 AND id = $2 AND status IN ('reported', 'approved') RETURNING id`,
    [org, req.params.id, req.user.id]
  );
  if (!rows[0]) throw new HttpError(400, 'The study needs a report before a clinician can review it.');
  res.json({ ok: true });
}));

router.get('/telemed/:appointmentId', requirePermission('telemed.join'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org, req.params.appointmentId];
  const own = patientClause(req, 'a.patient_id', params);
  const { rows } = await q(
    req,
    `SELECT a.*, p.first_name, p.last_name, u.full_name AS doctor_name
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users u ON u.id = a.doctor_id
     WHERE a.organization_id = $1 AND a.id = $2 ${own}`,
    params
  );
  if (!rows[0]) throw new HttpError(404, 'Visit not found.');
  const messages = await q(
    req,
    `SELECT m.*, u.full_name AS sender_name FROM consult_messages m
     LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.organization_id = $1 AND m.appointment_id = $2
     ORDER BY m.created_at`,
    [org, req.params.appointmentId]
  );
  res.json({ appointment: rows[0], messages: messages.rows });
}));

router.post('/telemed/:appointmentId/messages', requirePermission('telemed.join'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = String(req.body?.body || '').trim();
  if (!body) throw new HttpError(400, 'Message is empty.');
  const { rows } = await q(
    req,
    `INSERT INTO consult_messages (organization_id, appointment_id, sender_id, body)
     SELECT $1, a.id, $3, $4 FROM appointments a
     WHERE a.organization_id = $1 AND a.id = $2
       AND ($5::uuid IS NULL OR a.patient_id = $5)
     RETURNING *`,
    [org, req.params.appointmentId, req.user.id, body, req.user.roleKey === 'patient' ? req.user.patientId : null]
  );
  if (!rows[0]) throw new HttpError(404, 'Visit not found.');
  res.status(201).json({ message: rows[0] });
}));

router.get('/ai/brief/:patientId', requirePermission('ai.use'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org, req.params.patientId];
  const own = patientClause(req, 'id', params);
  const patient = await q(req, `SELECT * FROM patients WHERE organization_id = $1 AND id = $2 ${own}`, params);
  if (!patient.rowCount) throw new HttpError(404, 'Patient not found.');
  const [allergies, conditions, vitals, appointments, labs] = await Promise.all([
    q(req, `SELECT * FROM allergies WHERE organization_id = $1 AND patient_id = $2`, [org, req.params.patientId]),
    q(req, `SELECT * FROM conditions WHERE organization_id = $1 AND patient_id = $2`, [org, req.params.patientId]),
    q(req, `SELECT * FROM vitals WHERE organization_id = $1 AND patient_id = $2 ORDER BY recorded_at DESC LIMIT 1`, [org, req.params.patientId]),
    q(req, `SELECT status FROM appointments WHERE organization_id = $1 AND patient_id = $2`, [org, req.params.patientId]),
    q(req, `SELECT flag FROM lab_order_items WHERE organization_id = $1 AND lab_order_id IN (SELECT id FROM lab_orders WHERE patient_id = $2)`, [org, req.params.patientId])
  ]);
  const person = patient.rows[0];
  const noShows = appointments.rows.filter((row) => row.status === 'no_show').length;
  const visits = appointments.rows.length;
  const risk = visits >= 2 && noShows / visits >= 0.25 ? 'high' : noShows > 0 ? 'moderate' : 'low';
  const severe = allergies.rows.filter((row) => row.severity === 'severe');
  const latest = vitals.rows[0];
  const alerts = [];
  if (severe.length) alerts.push(`Severe allergy: ${severe.map((row) => row.substance).join(', ')}.`);
  if (latest?.systolic >= 140 || latest?.diastolic >= 90) alerts.push(`Last blood pressure was ${latest.systolic}/${latest.diastolic}.`);
  if (latest?.spo2 != null && latest.spo2 < 94) alerts.push(`Last oxygen saturation was ${latest.spo2}%.`);
  const abnormal = labs.rows.filter((row) => row.flag && row.flag !== 'normal').length;
  if (abnormal) alerts.push(`${abnormal} laboratory result${abnormal === 1 ? '' : 's'} outside the reference range.`);
  const summary = [
    `${person.first_name} ${person.last_name} (${person.mrn})`,
    conditions.rows.length ? `Active history includes ${conditions.rows.map((row) => row.name).join(', ')}.` : 'No prior diagnoses are recorded.',
    allergies.rows.length ? `Allergies: ${allergies.rows.map((row) => row.substance).join(', ')}.` : 'No allergies recorded.',
    `No-show heuristic is ${risk} (${noShows} of ${visits} visits).`
  ].join(' ');
  res.json({
    summary,
    alerts,
    noShowRisk: risk,
    source: 'chart-heuristic',
    disclaimer: 'This brief is generated from the chart. It is not a diagnosis.'
  });
}));

router.get('/ai/forecasts', requirePermission('ai.use'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const { rows } = await q(
    req,
    `SELECT m.name, m.reorder_level, COALESCE(SUM(b.quantity), 0)::int AS on_hand,
            COALESCE((
              SELECT SUM(ABS(sm.quantity)) FROM stock_movements sm
              WHERE sm.medicine_id = m.id AND sm.movement_type = 'sale'
                AND sm.created_at > now() - interval '30 days'
            ), 0)::int AS sold_30d
     FROM medicines m
     LEFT JOIN stock_batches b ON b.medicine_id = m.id
     WHERE m.organization_id = $1
     GROUP BY m.id
     ORDER BY on_hand ASC
     LIMIT 12`,
    [org]
  );
  const forecasts = rows.map((row) => {
    const daily = row.sold_30d / 30;
    const days = daily > 0 ? Math.round(row.on_hand / daily) : null;
    return { ...row, dailyUse: Number(daily.toFixed(2)), daysOfCover: days, reorder: row.on_hand <= row.reorder_level };
  });
  res.json({ forecasts, disclaimer: 'Forecast uses the last 30 days of dispenses. Sparse history means a rough estimate.' });
}));

function labOrdersSql(where) {
  return `SELECT o.*, p.first_name, p.last_name, p.mrn, u.full_name AS doctor_name,
            COALESCE(json_agg(json_build_object(
              'id', i.id, 'testId', i.lab_test_id, 'name', t.name, 'code', t.code, 'status', i.status,
              'resultValue', i.result_value, 'resultUnit', COALESCE(i.result_unit, t.unit), 'flag', i.flag, 'remarks', i.remarks,
              'critical', i.critical, 'specimenStatus', i.specimen_status,
              'refLow', COALESCE(i.ref_low_used, t.ref_low), 'refHigh', COALESCE(i.ref_high_used, t.ref_high),
              'refText', COALESCE(i.ref_text_used, t.ref_text),
              'unit', COALESCE(i.result_unit, t.unit),
              'catalogUnit', t.unit, 'catalogLow', t.ref_low, 'catalogHigh', t.ref_high, 'catalogText', t.ref_text
            )) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
     FROM lab_orders o
     JOIN patients p ON p.id = o.patient_id
     LEFT JOIN users u ON u.id = o.doctor_id
     LEFT JOIN lab_order_items i ON i.lab_order_id = o.id
     LEFT JOIN lab_tests t ON t.id = i.lab_test_id
     WHERE ${where}
     GROUP BY o.id, p.id, u.id`;
}

async function presentLabOrder(client, org, id) {
  const { rows } = await client.query(labOrdersSql('o.organization_id = $1 AND o.id = $2'), [org, id]);
  if (!rows[0]) throw new HttpError(404, 'Lab order not found.');
  return rows[0];
}

function num(value) {
  if (value === '' || value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export default router;
