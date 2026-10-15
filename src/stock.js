import { HttpError } from './http.js';

export function wholeQty(value, label) {
  const amount = Number(value);
  if (!Number.isInteger(amount)) throw new HttpError(400, `${label} must be a whole number.`);
  return amount;
}

export async function receiveBatch(client, input) {
  const quantity = wholeQty(input.quantity, 'Quantity');
  if (quantity <= 0) throw new HttpError(400, 'Quantity must be greater than zero.');
  const batchNo = String(input.batchNo || '').trim();
  if (!batchNo) throw new HttpError(400, 'A batch number is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.expiryOn || '')) throw new HttpError(400, 'An expiry date is required.');
  const cost = Math.round(Number(input.costPrice || 0) * 100) / 100;
  if (!Number.isFinite(cost) || cost < 0) throw new HttpError(400, 'Cost cannot be negative.');
  const reason = String(input.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Record why this stock is being received.');
  const medicine = await client.query(
    `SELECT id FROM medicines WHERE organization_id = $1 AND id = $2`,
    [input.org, input.medicineId]
  );
  if (!medicine.rowCount) throw new HttpError(400, 'Choose an inventory item.');

  const existing = await client.query(
    `SELECT id, to_char(expiry_on, 'YYYY-MM-DD') AS expiry_on
     FROM stock_batches
     WHERE organization_id = $1 AND clinic_id = $2 AND medicine_id = $3 AND batch_no = $4
     FOR UPDATE`,
    [input.org, input.clinicId, input.medicineId, batchNo]
  );
  let batchId;
  if (existing.rowCount) {
    if (existing.rows[0].expiry_on !== input.expiryOn) {
      throw new HttpError(400, 'That batch already exists with a different expiry date.');
    }
    await client.query(`UPDATE stock_batches SET quantity = quantity + $2 WHERE id = $1`, [existing.rows[0].id, quantity]);
    batchId = existing.rows[0].id;
  } else {
    const inserted = await client.query(
      `INSERT INTO stock_batches (organization_id, clinic_id, medicine_id, supplier_id, batch_no, expiry_on, quantity, cost_price)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [input.org, input.clinicId, input.medicineId, input.supplierId || null, batchNo, input.expiryOn, quantity, cost]
    );
    batchId = inserted.rows[0].id;
  }
  await client.query(
    `INSERT INTO stock_movements (organization_id, clinic_id, medicine_id, batch_id, movement_type, quantity, reason, created_by, authorized_by)
     VALUES ($1,$2,$3,$4,'receipt',$5,$6,$7,$7)`,
    [input.org, input.clinicId, input.medicineId, batchId, quantity, reason, input.userId]
  );
  return { batchId, quantity, cost };
}
