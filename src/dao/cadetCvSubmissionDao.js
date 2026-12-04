const db = require('../config/database');
const { randomUUID } = require('node:crypto');

let schemaPromise;
const ensureSupport = () => {
  if (!schemaPromise) {
    schemaPromise = db.query(`CREATE TABLE IF NOT EXISTS cadet_cv_submissions (
      id VARCHAR(36) PRIMARY KEY,
      cadet_id VARCHAR(36) NOT NULL,
      drive_id VARCHAR(36) NULL,
      uploaded_by VARCHAR(36) NULL,
      original_name VARCHAR(255) NOT NULL,
      file_data LONGBLOB NOT NULL,
      created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      INDEX idx_cadet_cv_history (cadet_id, created_at, id),
      CONSTRAINT fk_cadet_cv_submission_cadet FOREIGN KEY (cadet_id)
        REFERENCES cadets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`).catch((error) => {
      schemaPromise = undefined;
      throw error;
    });
  }
  return schemaPromise;
};

const create = async ({ cadetId, driveId, uploadedBy, filename, buffer }, connection) => {
  const id = randomUUID();
  await connection.query(
    `INSERT INTO cadet_cv_submissions (id, cadet_id, drive_id, uploaded_by, original_name, file_data)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, cadetId, driveId || null, uploadedBy || null, filename, buffer],
  );
  return id;
};

const listByCadet = async (cadetId) => {
  await ensureSupport();
  const [rows] = await db.query(
    `SELECT id, original_name, created_at FROM cadet_cv_submissions
     WHERE cadet_id = ? ORDER BY created_at DESC, id DESC`,
    [cadetId],
  );
  return rows;
};

const findFile = async (cadetId, submissionId) => {
  await ensureSupport();
  const [rows] = await db.query(
    `SELECT id, original_name, created_at, file_data FROM cadet_cv_submissions
     WHERE cadet_id = ? AND id = ?`,
    [cadetId, submissionId],
  );
  return rows[0];
};

const getCadetIdsWithCv = async (cadetIds) => {
  if (!cadetIds.length) return new Set();
  await ensureSupport();
  const [rows] = await db.query(
    'SELECT DISTINCT cadet_id FROM cadet_cv_submissions WHERE cadet_id IN (?)',
    [cadetIds],
  );
  return new Set(rows.map(({ cadet_id }) => cadet_id));
};

module.exports = { ensureSupport, create, listByCadet, findFile, getCadetIdsWithCv };
