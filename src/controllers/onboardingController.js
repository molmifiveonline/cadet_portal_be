const db = require('../config/database');
const { randomUUID } = require('node:crypto');
const { ensureAllocationEnabled, hasAllocatedVessel } = require('../services/allocationRules');
const activityLogDao = require('../dao/activityLogDao');
const {
  LEGACY_DOCUMENTS, httpError, describeChecklist, buildChecklistUpdate, validateDocumentIds, selectChecklistDocuments,
} = require('../services/onboardingRules');

const sendError = (res, error) => {
  if (!error.status) console.error('Onboarding Error:', error);
  res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Onboarding operation failed' });
};

const ONBOARDING_PAGE_SIZE = 25;
const onboardingFrom = `FROM onboarding o JOIN cadets c ON c.id=o.cadet_id
  JOIN allocations a ON a.id=o.allocation_id JOIN allocation_rank_lists rl ON rl.id=a.rank_list_id
  JOIN allocation_cycles ac ON ac.id=rl.cycle_id`;
const visibleOnboarding = 'ac.deleted_at IS NULL AND a.is_active=1 AND o.admission_source IS NOT NULL';
const vesselJoins = `LEFT JOIN institutes i ON i.id=c.institute_id
  LEFT JOIN vessels v ON v.id=a.vessel_id
  LEFT JOIN joining_plans pjp ON pjp.allocation_id=a.id AND pjp.vessel_role='Primary'
  LEFT JOIN vessels sv ON sv.id=a.secondary_vessel_id
  LEFT JOIN joining_plans sjp ON sjp.allocation_id=a.id AND sjp.vessel_role='Secondary'`;
const primaryVesselName = 'CASE WHEN pjp.id IS NOT NULL THEN pjp.vessel_name ELSE v.name END';
const secondaryVesselName = 'CASE WHEN sjp.id IS NOT NULL THEN sjp.vessel_name ELSE sv.name END';

const listOnboarding = async (req, res) => {
  try {
    const { status, department, search } = req.query;
    const requestedPage = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = ONBOARDING_PAGE_SIZE;
    const params = [];
    const conditions = [visibleOnboarding];
    if (status && status !== 'All') {
      if (!['Pending', 'Onboarded'].includes(status)) {
        throw httpError(400, 'Status must be Pending or Onboarded');
      }
      conditions.push('o.status=?');
      params.push(status);
    }
    if (department && department !== 'All') {
      if (!['Deck', 'Engine'].includes(department)) {
        throw httpError(400, 'Department must be Deck or Engine');
      }
      conditions.push('rl.department=?');
      params.push(department);
    }
    const searchText = typeof search === 'string' ? search.trim() : '';
    if (searchText) {
      conditions.push(`CONCAT_WS(' ', c.name_as_in_indos_cert, c.cadet_unique_id, i.institute_name,
        ac.allocation_number, ${primaryVesselName}, ${secondaryVesselName}) LIKE ? ESCAPE '='`);
      params.push(`%${searchText.replace(/[=%_]/g, '=$&')}%`);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;
    const [[countRows], [summaryRows]] = await Promise.all([
      db.query(`SELECT COUNT(*) AS total ${onboardingFrom} ${searchText ? vesselJoins : ''} ${where}`, params),
      db.query(`SELECT COUNT(CASE WHEN o.status='Pending' THEN 1 END) AS pending,
        COUNT(CASE WHEN o.status='Onboarded' THEN 1 END) AS onboarded,
        COUNT(CASE WHEN o.status='Pending' AND o.document_checklist IS NOT NULL AND (
          o.final_clearance=1
          OR JSON_CONTAINS(JSON_EXTRACT(o.document_checklist, '$[*].verified'), 'true')
          OR JSON_CONTAINS(JSON_EXTRACT(o.document_checklist, '$[*].verified'), '1')
        ) THEN 1 END) AS inProgress
        ${onboardingFrom} WHERE ${visibleOnboarding}`),
    ]);
    const total = Number(countRows[0].total);
    const totalPages = Math.ceil(total / limit);
    const page = Math.min(requestedPage, Math.max(1, totalPages));
    const [rows] = await db.query(
      `SELECT o.*,c.cadet_unique_id,c.name_as_in_indos_cert,c.email_id,c.course,i.institute_name,
              ac.allocation_number,rl.department,
              a.current_rank,a.allocation_status,a.secondary_allocation_status,
              ${primaryVesselName} AS primary_vessel_name,DATE_FORMAT(CASE WHEN pjp.id IS NOT NULL THEN pjp.joining_date ELSE v.joining_date END,'%Y-%m-%d') AS primary_joining_date,
              CASE WHEN pjp.id IS NOT NULL THEN pjp.reporting_port ELSE v.reporting_port END AS primary_reporting_port,pvt.name AS primary_vessel_type,
              ${secondaryVesselName} AS secondary_vessel_name,DATE_FORMAT(CASE WHEN sjp.id IS NOT NULL THEN sjp.joining_date ELSE sv.joining_date END,'%Y-%m-%d') AS secondary_joining_date,
              CASE WHEN sjp.id IS NOT NULL THEN sjp.reporting_port ELSE sv.reporting_port END AS secondary_reporting_port,svt.name AS secondary_vessel_type,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ',updated_user.first_name,updated_user.last_name)),''),updated_user.email) AS updated_by_name,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ',completed_user.first_name,completed_user.last_name)),''),completed_user.email) AS completed_by_name
       ${onboardingFrom}
       ${vesselJoins}
       LEFT JOIN vessel_types pvt ON pvt.id=a.vessel_type_id
       LEFT JOIN vessel_types svt ON svt.id=a.secondary_vessel_type_id
       LEFT JOIN users updated_user ON updated_user.id=o.updated_by
       LEFT JOIN users completed_user ON completed_user.id=o.completed_by
       ${where}
       ORDER BY o.status='Pending' DESC,COALESCE(primary_joining_date,secondary_joining_date),c.name_as_in_indos_cert,o.id
       LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit],
    );
    res.json({
      success: true,
      data: rows.map((row) => ({ ...row, ...describeChecklist(row.document_checklist, row.final_clearance) })),
      pagination: { page, limit, total, totalPages },
      summary: summaryRows[0],
    });
  } catch (error) { sendError(res, error); }
};

const listDocuments = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id,name,is_active FROM onboarding_document_master ORDER BY name,id');
    res.json({ success: true, data: rows });
  } catch (error) { sendError(res, error); }
};

const saveDocument = async (req, res) => {
  try {
    const { name, is_active = true } = req.body || {};
    const label = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
    if (!label || label.length > 150) throw httpError(400, 'Enter a document name of up to 150 characters');
    if (![true, false, 0, 1].includes(is_active)) throw httpError(400, 'Select an active or inactive status');

    const id = req.params.id || randomUUID();
    const document = { name: label, is_active: Number(is_active) };
    if (req.params.id) {
      const [result] = await db.query('UPDATE onboarding_document_master SET ? WHERE id=?', [document, id]);
      if (!result.affectedRows) throw httpError(404, 'Onboarding document not found');
    } else {
      await db.query('INSERT INTO onboarding_document_master SET ?', [{ id, ...document }]);
    }
    res.status(req.params.id ? 200 : 201).json({ success: true, data: { id, ...document } });
  } catch (error) {
    sendError(res, error.code === 'ER_DUP_ENTRY' ? httpError(409, 'A document with this name already exists') : error);
  }
};

const logChecklistChange = (connection, req, row, action, details) =>
  activityLogDao.createLog(req.user.id, action,
    `${row.name_as_in_indos_cert} (${row.cadet_unique_id}) in ${row.department} allocation ${row.allocation_number} · ${details}`,
    req.ip || req.connection?.remoteAddress, connection);

const updateOnboardingRecord = async (req, res, update) => {
  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [[row]] = await connection.query(
      `SELECT o.*,c.name_as_in_indos_cert,c.cadet_unique_id,
              rl.department,ac.allocation_number,ac.deleted_at AS cycle_deleted_at,a.is_active,
              a.vessel_id,a.allocation_status,a.secondary_vessel_id,a.secondary_allocation_status
       FROM onboarding o
       JOIN cadets c ON c.id=o.cadet_id
       JOIN allocations a ON a.id=o.allocation_id
       JOIN allocation_rank_lists rl ON rl.id=a.rank_list_id
       JOIN allocation_cycles ac ON ac.id=rl.cycle_id
       WHERE o.id=? FOR UPDATE`, [req.params.id],
    );
    if (!row) throw httpError(404, 'Onboarding record not found');
    ensureAllocationEnabled(row);
    if (row.status === 'Onboarded') throw httpError(409, 'Completed onboarding records are locked');
    if (!row.admission_source || !Number(row.is_active)) {
      throw httpError(409, 'Save an Allocated vessel before starting onboarding');
    }
    const data = await update(connection, row);
    await connection.commit();
    res.json({ success: true, data });
  } catch (error) {
    if (connection) await connection.rollback();
    sendError(res, error);
  } finally {
    connection?.release();
  }
};

const chooseDocuments = (req, res) => updateOnboardingRecord(req, res, async (connection, row) => {
  const documentIds = validateDocumentIds(req.body?.document_ids);
  const [available] = documentIds.length
    ? await connection.query('SELECT id,name,is_active FROM onboarding_document_master WHERE id IN (?) FOR UPDATE', [documentIds])
    : [[]];
  const documents = selectChecklistDocuments(row.document_checklist, documentIds, available);
  await connection.query(
    'UPDATE onboarding SET document_checklist=?,final_clearance=0,updated_by=? WHERE id=?',
    [JSON.stringify(documents), req.user.id, row.id],
  );
  await logChecklistChange(connection, req, row, 'UPDATE_ONBOARDING_DOCUMENTS',
    `Required documents: ${documents.map(({ name }) => name).join(', ') || 'None'}`);
  return { ...describeChecklist(documents, 0), final_clearance: 0 };
});

const updateChecklist = (req, res) => updateOnboardingRecord(req, res, async (connection, row) => {
  const checklist = buildChecklistUpdate(row, req.body);
  const complete = Boolean(checklist.final_clearance);
  if (complete && !hasAllocatedVessel({
    primaryVesselId: row.vessel_id,
    primaryStatus: row.allocation_status,
    secondaryVesselId: row.secondary_vessel_id,
    secondaryStatus: row.secondary_allocation_status,
  })) {
    throw httpError(409, 'An Allocated vessel is required to complete onboarding');
  }
  const status = complete ? 'Onboarded' : 'Pending';
  const completedAt = complete ? new Date() : null;
  const legacyKeys = new Set(LEGACY_DOCUMENTS.map(({ id }) => id));
  const legacy = Object.fromEntries(checklist.document_checklist.filter(({ id }) => legacyKeys.has(id))
    .map(({ id, verified }) => [id, Number(verified)]));
  await connection.query('UPDATE onboarding SET ? WHERE id=?', [{
    ...legacy,
    document_checklist: JSON.stringify(checklist.document_checklist),
    final_clearance: checklist.final_clearance,
    status,
    updated_by: req.user.id,
    completed_by: complete ? req.user.id : null,
    completed_at: completedAt,
  }, row.id]);
  if (complete) {
    await connection.query(
      "UPDATE cadets SET status='Onboarded',workflow_phase='selected',workflow_result='onboarded',workflow_updated_at=NOW() WHERE id=?",
      [row.cadet_id],
    );
  }
  const before = describeChecklist(row.document_checklist, row.final_clearance).document_checklist;
  const changes = checklist.document_checklist
    .filter(({ verified }, index) => verified !== before[index].verified)
    .map(({ name, verified }) => `${name}: ${verified ? 'Yes' : 'No'}`);
  if (complete) changes.push('Final Clearance: Yes');
  await logChecklistChange(connection, req, row, complete ? 'COMPLETE_CADET_ONBOARDING' : 'UPDATE_CADET_ONBOARDING',
    changes.join('; ') || 'No checklist changes');
  return { ...legacy, ...checklist, status, completed_at: completedAt };
});

module.exports = { listOnboarding, listDocuments, saveDocument, chooseDocuments, updateChecklist };
