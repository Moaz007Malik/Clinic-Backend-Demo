import { Router } from 'express';
import { q, tx } from '../db.js';
import { asyncRoute, HttpError } from '../http.js';
import { requireAuth, requirePermission } from '../auth.js';
import { assertClinic, audit, clinicClause, notify, patientClause, requireOrg } from '../scope.js';

const router = Router();
router.use(requireAuth);

const STATUSES = ['scheduled', 'confirmed', 'checked_in', 'in_consult', 'completed', 'cancelled', 'no_show', 'left', 'redirected'];
const OPEN = ['cancelled', 'no_show', 'left', 'redirected'];
const APPOINTMENT_TYPES = ['consultation', 'follow_up', 'procedure'];

function clockMinutes(value) {
  const [hours, mins] = String(value).slice(0, 5).split(':').map(Number);
  return hours * 60 + (mins || 0);
}

function clockStamp(total) {
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

async function assertWorking(client, org, clinicId, doctorId, start, end) {
  if (!doctorId) return;
  const check = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM doctor_leaves
       WHERE organization_id = $1 AND user_id = $2 AND status = 'approved'
         AND starts_on <= ($3 AT TIME ZONE 'Asia/Muscat')::date
         AND ends_on >= ($3 AT TIME ZONE 'Asia/Muscat')::date
     ) AS on_leave,
     EXISTS (
       SELECT 1 FROM doctor_schedules
       WHERE organization_id = $1 AND user_id = $2 AND clinic_id = $4
         AND weekday = EXTRACT(DOW FROM ($3 AT TIME ZONE 'Asia/Muscat'))::int
         AND start_time <= ($3 AT TIME ZONE 'Asia/Muscat')::time
         AND end_time >= ($5 AT TIME ZONE 'Asia/Muscat')::time
     ) AS covered`,
    [org, doctorId, start, clinicId, end]
  );
  if (check.rows[0].on_leave) throw new HttpError(400, 'That doctor is on leave that day.');
  if (!check.rows[0].covered) throw new HttpError(400, 'That doctor is not working at this clinic for the full visit.');
}

function shiftVisit(start, index, every) {
  if (index === 0) return new Date(start.getTime());
  if (every === 'month') {
    const wall = new Date(start.getTime() + 4 * 60 * 60 * 1000);
    const day = wall.getUTCDate();
    const next = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + index, 1, wall.getUTCHours(), wall.getUTCMinutes()));
    const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, last));
    return new Date(next.getTime() - 4 * 60 * 60 * 1000);
  }
  const days = every === 'day' ? index : index * 7;
  return new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
}

async function assertFree(client, org, { doctorId, patientId, start, end, exceptId }) {
  if (doctorId) {
    const clash = await client.query(
      `SELECT 1 FROM appointments
       WHERE organization_id = $1 AND doctor_id = $2
         AND NOT (status = ANY($3::text[]))
         AND starts_at < $4 AND ends_at > $5
         AND ($6::uuid IS NULL OR id <> $6)
       LIMIT 1`,
      [org, doctorId, OPEN, end, start, exceptId || null]
    );
    if (clash.rowCount) throw new HttpError(400, 'That provider already has a visit in this time.');
  }
  const patientClash = await client.query(
    `SELECT 1 FROM appointments
     WHERE organization_id = $1 AND patient_id = $2
       AND NOT (status = ANY($3::text[]))
       AND starts_at < $4 AND ends_at > $5
       AND ($6::uuid IS NULL OR id <> $6)
     LIMIT 1`,
    [org, patientId, OPEN, end, start, exceptId || null]
  );
  if (patientClash.rowCount) throw new HttpError(400, 'This patient already has a visit at that time.');
}

router.get('/', requirePermission('appointments.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  let dateSql = '';
  if (req.query.from && req.query.to) {
    params.push(req.query.from, req.query.to);
    dateSql = ` AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
  } else if (req.query.date) {
    params.push(req.query.date);
    dateSql = ` AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = $${params.length}::date`;
  }
  if (req.query.doctorId) {
    params.push(req.query.doctorId);
    dateSql += ` AND a.doctor_id = $${params.length}`;
  }
  if (req.query.status) {
    params.push(req.query.status);
    dateSql += ` AND a.status = $${params.length}`;
  }
  const clinic = clinicClause(req, 'a.clinic_id', params);
  const own = patientClause(req, 'a.patient_id', params);
  const { rows } = await q(
    req,
    `SELECT a.*, p.first_name, p.last_name, p.mrn, p.phone AS patient_phone, p.email AS patient_email,
            u.full_name AS doctor_name, c.name AS clinic_name
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users u ON u.id = a.doctor_id
     LEFT JOIN clinics c ON c.id = a.clinic_id
     WHERE a.organization_id = $1 ${dateSql} ${clinic} ${own}
     ORDER BY a.starts_at`,
    params
  );
  res.json({ appointments: rows });
}));

router.get('/queue', requirePermission('appointments.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  const clinic = clinicClause(req, 'a.clinic_id', params);
  const { rows } = await q(
    req,
    `SELECT a.id, a.token_number, a.queue_status, a.status, a.starts_at, a.visit_type,
            p.first_name, p.last_name, u.full_name AS doctor_name
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users u ON u.id = a.doctor_id
     WHERE a.organization_id = $1
       AND (a.starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date
       AND a.status IN ('checked_in', 'in_consult', 'confirmed', 'scheduled')
       ${clinic}
     ORDER BY a.token_number NULLS LAST, a.starts_at`,
    params
  );
  res.json({ queue: rows });
}));

router.get('/waiting-list', requirePermission('appointments.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const params = [org];
  const clinic = clinicClause(req, 'w.clinic_id', params);
  const own = patientClause(req, 'w.patient_id', params);
  const { rows } = await q(
    req,
    `SELECT w.*, p.first_name, p.last_name, p.mrn, u.full_name AS doctor_name
     FROM waiting_list w
     JOIN patients p ON p.id = w.patient_id
     LEFT JOIN users u ON u.id = w.doctor_id
     WHERE w.organization_id = $1 AND w.status = 'waiting' ${clinic} ${own}
     ORDER BY w.created_at`,
    params
  );
  res.json({ waiting: rows });
}));

router.get('/prepare', requirePermission('appointments.read'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinicId = req.clinicId;
  if (!clinicId) throw new HttpError(400, 'Choose a branch.');
  assertClinic(req, clinicId);
  const duration = Math.min(Math.max(Number(req.query.duration || 20), 10), 180);
  const date = String(req.query.date || '');
  let patient = null;
  if (req.query.patientId) {
    const found = await q(
      req,
      `SELECT p.id, p.first_name, p.last_name, p.mrn, p.email, p.phone,
              COALESCE((
                SELECT SUM(balance) FROM invoices
                WHERE organization_id = p.organization_id AND patient_id = p.id AND status IN ('open', 'partial')
              ), 0)::float AS outstanding,
              COALESCE((
                SELECT count(*) FROM invoices
                WHERE organization_id = p.organization_id AND patient_id = p.id AND status IN ('open', 'partial')
              ), 0)::int AS open_invoices
       FROM patients p
       WHERE p.organization_id = $1 AND p.id = $2`,
      [org, req.query.patientId]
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
      phone: row.phone,
      outstanding: row.outstanding,
      openInvoices: row.open_invoices,
      insurance: cover.rows
    };
  }

  const people = await q(
    req,
    `SELECT u.id, u.full_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.organization_id = $1 AND u.status = 'active' AND r.key = 'doctor'
       AND (u.clinic_id = $2 OR EXISTS (
         SELECT 1 FROM doctor_schedules s WHERE s.user_id = u.id AND s.organization_id = u.organization_id AND s.clinic_id = $2
       ))
     ORDER BY u.full_name`,
    [org, clinicId]
  );

  let slots = [];
  let doctors = people.rows.map((doctor) => ({ id: doctor.id, name: doctor.full_name, working: false, onLeave: false, windows: [] }));
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const [schedules, leaves, busy] = await Promise.all([
      q(req, `SELECT user_id, start_time::text AS start_time, end_time::text AS end_time, slot_minutes
              FROM doctor_schedules
              WHERE organization_id = $1 AND clinic_id = $2 AND weekday = EXTRACT(DOW FROM $3::date)::int`, [org, clinicId, date]),
      q(req, `SELECT user_id FROM doctor_leaves
              WHERE organization_id = $1 AND status = 'approved' AND starts_on <= $2::date AND ends_on >= $2::date`, [org, date]),
      q(req, `SELECT doctor_id, to_char(starts_at AT TIME ZONE 'Asia/Muscat', 'HH24:MI') AS start_at,
                     to_char(ends_at AT TIME ZONE 'Asia/Muscat', 'HH24:MI') AS end_at
              FROM appointments
              WHERE organization_id = $1 AND clinic_id = $2
                AND NOT (status = ANY($3::text[]))
                AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = $4::date
                AND doctor_id IS NOT NULL`, [org, clinicId, OPEN, date])
    ]);
    const away = new Set(leaves.rows.map((row) => row.user_id));
    const byDoctor = new Map();
    schedules.rows.forEach((row) => {
      const list = byDoctor.get(row.user_id) || [];
      list.push({ start: clockMinutes(row.start_time), end: clockMinutes(row.end_time), slot: Math.max(Number(row.slot_minutes) || 20, 10) });
      byDoctor.set(row.user_id, list);
    });
    const booked = new Map();
    busy.rows.forEach((row) => {
      const list = booked.get(row.doctor_id) || [];
      list.push({ start: clockMinutes(row.start_at), end: clockMinutes(row.end_at) });
      booked.set(row.doctor_id, list);
    });
    doctors = people.rows.map((doctor) => {
      const windows = byDoctor.get(doctor.id) || [];
      return {
        id: doctor.id,
        name: doctor.full_name,
        onLeave: away.has(doctor.id),
        working: windows.length > 0 && !away.has(doctor.id),
        windows: windows.map((window) => `${clockStamp(window.start)}–${clockStamp(window.end)}`)
      };
    });
    const times = new Set();
    doctors.filter((doctor) => doctor.working).forEach((doctor) => {
      (byDoctor.get(doctor.id) || []).forEach((window) => {
        for (let cursor = window.start; cursor + duration <= window.end; cursor += window.slot) times.add(cursor);
      });
    });
    slots = [...times].sort((a, b) => a - b).map((time) => ({
      time: clockStamp(time),
      doctors: doctors.filter((doctor) => doctor.working).map((doctor) => {
        const windows = byDoctor.get(doctor.id) || [];
        const inside = windows.some((window) => time >= window.start && time + duration <= window.end);
        const clash = (booked.get(doctor.id) || []).some((visit) => time < visit.end && time + duration > visit.start);
        return { id: doctor.id, name: doctor.name, free: inside && !clash };
      })
    }));
  }

  res.json({ patient, doctors, slots, duration });
}));

router.post('/', requirePermission('appointments.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = req.body || {};
  if (!body.patientId || !body.startsAt) throw new HttpError(400, 'Patient and start time are required.');
  const clinicId = body.clinicId || req.clinicId;
  if (!clinicId) throw new HttpError(400, 'Choose a branch.');
  assertClinic(req, clinicId);
  if (req.user.roleKey === 'patient' && body.patientId !== req.user.patientId) {
    throw new HttpError(403, 'You can only book for your own chart.');
  }
  const visitType = ['in_person', 'walk_in', 'telemedicine'].includes(body.visitType) ? body.visitType : 'in_person';
  const appointmentType = APPOINTMENT_TYPES.includes(body.appointmentType) ? body.appointmentType : 'consultation';
  const duration = Math.min(Math.max(Number(body.durationMinutes || 20), 10), 180);
  const every = ['week', 'month', 'day'].includes(body.repeatEvery) ? body.repeatEvery : 'week';
  const repeat = Math.min(Math.max(Number(body.repeatCount || 1), 1), 12);
  const created = await tx(req, async (client) => {
    const patient = await client.query(`SELECT id, first_name, email, portal_user_id FROM patients WHERE id = $1 AND organization_id = $2`, [body.patientId, org]);
    if (!patient.rowCount) throw new HttpError(404, 'Patient not found.');
    const seriesId = repeat > 1 ? crypto.randomUUID() : null;
    const rows = [];
    const origin = new Date(body.startsAt);
    if (Number.isNaN(origin.getTime())) throw new HttpError(400, 'Start time is invalid.');
    for (let index = 0; index < repeat; index += 1) {
      const start = shiftVisit(origin, index, every);
      const end = new Date(start.getTime() + duration * 60000);
      await assertWorking(client, org, clinicId, body.doctorId || null, start, end);
      await assertFree(client, org, { doctorId: body.doctorId || null, patientId: body.patientId, start, end });
      const inserted = await client.query(
        `INSERT INTO appointments (
           organization_id, clinic_id, patient_id, doctor_id, room_id, starts_at, ends_at,
           visit_type, appointment_type, status, reason, notes, queue_status, series_id, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [
          org,
          clinicId,
          body.patientId,
          body.doctorId || null,
          body.roomId || null,
          start,
          end,
          visitType,
          appointmentType,
          visitType === 'walk_in' ? 'checked_in' : 'scheduled',
          body.reason || null,
          body.notes || null,
          visitType === 'walk_in' ? 'waiting' : 'booked',
          seriesId,
          req.user.id
        ]
      );
      const appointment = inserted.rows[0];
      if (visitType === 'telemedicine') {
        const roomUrl = `https://meet.jit.si/Linden${appointment.id.replace(/-/g, '')}`;
        const updated = await client.query(`UPDATE appointments SET room_url = $1 WHERE id = $2 RETURNING *`, [roomUrl, appointment.id]);
        rows.push(updated.rows[0]);
      } else if (visitType === 'walk_in') {
        const token = await client.query(
          `SELECT COALESCE(MAX(token_number), 0) + 1 AS n FROM appointments
           WHERE organization_id = $1 AND clinic_id = $2
             AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date`,
          [org, clinicId]
        );
        const updated = await client.query(
          `UPDATE appointments SET token_number = $1 WHERE id = $2 RETURNING *`,
          [token.rows[0].n, appointment.id]
        );
        rows.push(updated.rows[0]);
      } else {
        rows.push(appointment);
      }
    }
    const whenText = new Date(body.startsAt).toLocaleString('en-OM', { timeZone: 'Asia/Muscat' });
    const channels = ['in_app', 'sms'];
    if (patient.rows[0].email) channels.push('email');
    await notify(client, {
      organizationId: org,
      userId: patient.rows[0].portal_user_id,
      patientId: body.patientId,
      title: 'Appointment booked',
      body: `${patient.rows[0].first_name} has an appointment on ${whenText}.`,
      triggerKey: 'appointment.booked',
      channels
    });
    if (patient.rows[0].email) {
      await notify(client, {
        organizationId: org,
        userId: patient.rows[0].portal_user_id,
        patientId: body.patientId,
        title: 'Appointment reminder',
        body: `Reminder: ${patient.rows[0].first_name} is booked on ${whenText}.`,
        triggerKey: 'appointment.reminder',
        channels: ['email']
      });
    }
    let doctorName = null;
    if (body.doctorId) {
      const doctor = await client.query(`SELECT full_name FROM users WHERE id = $1 AND organization_id = $2`, [body.doctorId, org]);
      doctorName = doctor.rows[0]?.full_name || null;
      if (body.doctorId !== req.user.id) {
        await notify(client, {
          organizationId: org,
          userId: body.doctorId,
          title: 'New appointment',
          body: `${patient.rows[0].first_name} is booked with you on ${whenText}.`,
          triggerKey: 'appointment.doctor',
          channels: ['in_app']
        });
      }
    }
    const desk = await client.query(
      `SELECT u.id, u.full_name
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.organization_id = $1 AND u.status = 'active' AND r.key = 'receptionist'
         AND (u.clinic_id = $2 OR u.clinic_id IS NULL)
         AND u.id <> $3
         AND ($4::uuid IS NULL OR u.id <> $4)`,
      [org, clinicId, req.user.id, body.doctorId || null]
    );
    for (const person of desk.rows) {
      await notify(client, {
        organizationId: org,
        userId: person.id,
        title: 'Appointment added',
        body: `${patient.rows[0].first_name} is booked on ${whenText}${doctorName ? ` with ${doctorName}` : ''}.`,
        triggerKey: 'appointment.desk',
        channels: ['in_app']
      });
    }
    await audit(client, req, 'appointment.booked', 'appointments', rows[0].id, { repeat, appointmentType });
    return {
      appointments: rows,
      notices: {
        patient: patient.rows[0].first_name,
        email: Boolean(patient.rows[0].email),
        doctor: doctorName,
        desk: desk.rows.map((person) => person.full_name)
      }
    };
  });
  res.status(201).json(created);
}));

router.post('/waiting-list', requirePermission('appointments.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const clinicId = req.body?.clinicId || req.clinicId;
  if (!req.body?.patientId || !clinicId) throw new HttpError(400, 'Patient and branch are required.');
  assertClinic(req, clinicId);
  const { rows } = await q(
    req,
    `INSERT INTO waiting_list (organization_id, clinic_id, patient_id, doctor_id, preferred_on, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [org, clinicId, req.body.patientId, req.body.doctorId || null, req.body.preferredOn || null, req.body.notes || null]
  );
  res.status(201).json({ item: rows[0] });
}));

router.patch('/:id', requirePermission('appointments.write'), asyncRoute(async (req, res) => {
  const org = requireOrg(req);
  const body = req.body || {};
  const current = await q(req, `SELECT * FROM appointments WHERE organization_id = $1 AND id = $2`, [org, req.params.id]);
  if (!current.rowCount) throw new HttpError(404, 'Appointment not found.');
  if (req.user.roleKey === 'patient' && current.rows[0].patient_id !== req.user.patientId) {
    throw new HttpError(403, 'That appointment belongs to another patient.');
  }
  const appointment = current.rows[0];
  const updated = await tx(req, async (client) => {
    let token = appointment.token_number;
    let queue = body.queueStatus || appointment.queue_status;
    const status = body.status || appointment.status;
    if (status && !STATUSES.includes(status)) throw new HttpError(400, 'Unknown appointment status.');
    if (status === 'checked_in' && !token) {
      const next = await client.query(
        `SELECT COALESCE(MAX(token_number), 0) + 1 AS n FROM appointments
         WHERE organization_id = $1 AND clinic_id = $2
           AND (starts_at AT TIME ZONE 'Asia/Muscat')::date = (now() AT TIME ZONE 'Asia/Muscat')::date`,
        [org, appointment.clinic_id]
      );
      token = next.rows[0].n;
      queue = 'waiting';
    }
    if (status === 'in_consult') queue = 'called';
    if (status === 'completed' || status === 'cancelled' || status === 'no_show' || status === 'left' || status === 'redirected') queue = 'done';
    const starts = body.startsAt ? new Date(body.startsAt) : new Date(appointment.starts_at);
    if (Number.isNaN(starts.getTime())) throw new HttpError(400, 'Start time is invalid.');
    const currentMinutes = Math.max(10, Math.round((new Date(appointment.ends_at) - new Date(appointment.starts_at)) / 60000) || 20);
    const minutes = body.durationMinutes ? Math.min(Math.max(Number(body.durationMinutes), 10), 180) : currentMinutes;
    const ends = body.startsAt || body.durationMinutes ? new Date(starts.getTime() + minutes * 60000) : new Date(appointment.ends_at);
    const doctorId = body.doctorId === '' ? null : (body.doctorId || appointment.doctor_id);
    const visitType = ['in_person', 'walk_in', 'telemedicine'].includes(body.visitType) ? body.visitType : appointment.visit_type;
    const appointmentType = APPOINTMENT_TYPES.includes(body.appointmentType) ? body.appointmentType : (appointment.appointment_type || 'consultation');
    if (!OPEN.includes(status)) {
      await assertWorking(client, org, appointment.clinic_id, doctorId, starts, ends);
      await assertFree(client, org, { doctorId, patientId: appointment.patient_id, start: starts, end: ends, exceptId: appointment.id });
    }
    const saved = await client.query(
      `UPDATE appointments
       SET status = $3, starts_at = $4, ends_at = $5, doctor_id = $6, visit_type = $7, appointment_type = $8,
           reason = COALESCE($9, reason), notes = COALESCE($10, notes), token_number = $11, queue_status = $12
       WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      [org, req.params.id, status, starts, ends, doctorId, visitType, appointmentType, body.reason || null, body.notes || null, token, queue]
    );
    if (['cancelled', 'no_show', 'completed'].includes(status) || body.startsAt) {
      const person = await client.query(`SELECT email, first_name FROM patients WHERE id = $1`, [appointment.patient_id]);
      const channels = ['in_app'];
      if (person.rows[0]?.email) channels.push('email');
      const title = status === 'cancelled' ? 'Appointment cancelled' : status === 'no_show' ? 'Appointment missed' : body.startsAt ? 'Appointment rescheduled' : 'Appointment update';
      await notify(client, {
        organizationId: org,
        patientId: appointment.patient_id,
        title,
        body: status === 'no_show' ? 'A visit was marked as a no-show.' : status === 'completed' ? 'The visit was marked completed.' : 'Your appointment was updated.',
        triggerKey: `appointment.${status}`,
        channels
      });
    }
    await audit(client, req, 'appointment.updated', 'appointments', req.params.id, { status });
    return saved.rows[0];
  });
  res.json({ appointment: updated });
}));

export default router;
