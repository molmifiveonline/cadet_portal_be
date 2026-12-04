const ExcelJS = require('exceljs');
const { v4: uuid } = require('uuid');
const db = require('../config/database');
const cadetDao = require('../dao/cadetDao');
const { getTableColumns } = require('./schemaCompatibilityService');
const { getAssessmentScore } = require('./assessmentScoreService');
const { readInterviewJson, getInterviewTotal } = require('./interviewScoreService');
const { buildInterviewOutcomeUpdate } = require('./recruitmentWorkflowService');
const {
  fields, legacyFields, assessmentDecisionFields, firstCadetRow, snapshotSheetName, panelSnapshotHeading,
  parseAssessmentDecision, readStoredAssessmentDecision,
  interviewDecision, parseInterviewDecision, readStoredInterviewDecision,
  normalizeInterviewerName, readCadetInterviewers, getInterviewPanel,
  queueDate, parseQueueDate,
} = require('./assessmentQueueFields');

class AssessmentImportError extends Error {
  constructor(message, status = 400, errors = []) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

const normalizeId = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const normalizeHeading = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const isEmpty = (value) => value == null || (typeof value === 'string' && !value.trim());

const comparableInterviewDecision = (value) => {
  // A stored Pending outcome is exported as an empty Interview Decision cell.
  if (isEmpty(value) || normalizeHeading(value) === 'pending') return null;
  return readStoredInterviewDecision(value) ?? value;
};

const parseImportWorkbook = async (buffer, driveId) => {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new AssessmentImportError('Open the recruitment drive workbook in Excel and save it as .xlsx.');
  }
  const sheet = workbook.worksheets.find((item) => item.state === 'visible');
  const layouts = sheet && isEmpty(sheet.getCell(`${interviewDecision.column}6`).value)
    ? [assessmentDecisionFields, legacyFields]
    : [fields];
  const workbookFields = sheet && normalizeHeading(sheet.getCell('C6').value) === 'cadet id' &&
    layouts.find((layout) => layout.every(({ column, label, key, kind }) => {
      const headerRow = label === 'REMARKS' || kind === 'interview-decision' ? 6 : 7;
      const header = normalizeHeading(sheet.getCell(`${column}${headerRow}`).value);
      return header === normalizeHeading(label) || (key === 'evaluation_score' && header === 'interviewers remark (8)');
    }));
  if (!workbookFields) throw new AssessmentImportError('Use the Excel workbook downloaded from Assessment Queue or Interview Queue with its original headers.');
  if (sheet.rowCount > 10010) throw new AssessmentImportError('The workbook exceeds the 10,000-row import limit.');

  const snapshot = workbook.getWorksheet(snapshotSheetName);
  const originals = snapshot ? new Map() : null;
  const panelSnapshotColumn = workbookFields.length + 2;
  const hasPanelSnapshot = snapshot?.getCell(1, panelSnapshotColumn).value === panelSnapshotHeading;
  const dateSnapshotColumn = panelSnapshotColumn + 2;
  const originalDates = snapshot?.getCell(1, dateSnapshotColumn).value === queueDate.snapshotHeading ? new Map() : null;
  const originalDate = originalDates && parseQueueDate(snapshot.getCell(1, dateSnapshotColumn + 1).value);
  if (snapshot) {
    if (snapshot.getCell('A1').value !== driveId) {
      throw new AssessmentImportError('This workbook was downloaded for a different recruitment drive.');
    }
    snapshot.eachRow((row, number) => {
      const id = normalizeId(row.getCell(1).value);
      if (number <= 1 || !id) return;
      originals.set(id, workbookFields.map((_, i) => row.getCell(i + 2).value));
      if (originalDates) {
        originalDates.set(id, queueDate.fields.map((_, i) => parseQueueDate(row.getCell(dateSnapshotColumn + i).value)));
      }
    });
  }

  const rows = [];
  const panelRows = [];
  const dateEntries = [];
  sheet.eachRow((row, number) => {
    if (number < firstCadetRow) return;
    const labelCell = row.getCell('B');
    const name = labelCell.value;
    const panelLabel = typeof name === 'string' &&
      /^NAME OF (?:(\d+)(?:ST|ND|RD) INTERVIEWER|INTERVIEWER (\d+))\s*:/i.exec(name);
    if (panelLabel) {
      if (normalizeHeading(row.getCell(queueDate.labelColumn).value) === normalizeHeading(queueDate.label)) {
        const value = row.getCell(queueDate.valueColumn).value;
        if (!isEmpty(value)) dateEntries.push({ number, value });
      }
      const position = Number(panelLabel[1] || panelLabel[2]) + 1;
      const nameCell = row.getCell('C');
      const originalRow = hasPanelSnapshot && position <= snapshot.rowCount ? snapshot.getRow(position) : null;
      panelRows.push({
        number,
        name: nameCell.master === labelCell ? row.getCell('D').value : nameCell.value,
        designation: row.getCell('L').value,
        original: hasPanelSnapshot ? {
          name: originalRow?.getCell(panelSnapshotColumn).value,
          designation: originalRow?.getCell(panelSnapshotColumn + 1).value,
        } : null,
      });
      return;
    }
    const id = row.getCell('C').value;
    const values = workbookFields.map(({ column, kind }) => kind === 'calculated' ? null : row.getCell(column).value);
    if (isEmpty(id) && isEmpty(name) && values.every(isEmpty)) return;
    rows.push({ number, id, values });
  });
  if (!rows.length) throw new AssessmentImportError('The workbook contains no cadet rows.');
  if (rows.length > 10000) throw new AssessmentImportError('The workbook exceeds the 10,000-row import limit.');
  const enteredDate = dateEntries[0];
  const parsedDate = enteredDate && parseQueueDate(enteredDate.value, workbook.properties.date1904);
  if (dateEntries.length > 1 || (enteredDate && !parsedDate)) {
    throw new AssessmentImportError('Fix the Excel row errors and upload the file again.', 422, [
      { row: enteredDate.number, field: 'Date', message: dateEntries.length > 1
        ? 'Enter one date in the workbook footer.'
        : 'Enter a valid date in DD-MM-YYYY format.' },
    ]);
  }
  const queue = snapshot?.getCell('B1').value === 'interview' ? 'interview' : 'assessment';
  const dateEdit = parsedDate && parsedDate !== originalDate ? { number: enteredDate.number, date: parsedDate } : null;
  return { rows, originals, panelRows, queue, workbookFields, dateEdit, originalDates };
};

const parseMark = (value) => {
  if (isEmpty(value) || !['number', 'string'].includes(typeof value)) return null;
  const text = String(value).trim().replace(/%$/, '').trim();
  const number = Number(text);
  return /^\d+(?:\.\d+)?$/.test(text) && number <= 100 ? number : null;
};

const valuesMatch = (first, second, kind) => {
  if (first === second || (isEmpty(first) && isEmpty(second))) return true;
  if (kind === 'decision') {
    const decision = readStoredAssessmentDecision(first);
    return decision !== null && decision === readStoredAssessmentDecision(second);
  }
  if (kind === 'interview-decision') {
    return comparableInterviewDecision(first) === comparableInterviewDecision(second);
  }
  if (kind === 'text') {
    return typeof first === 'string' && typeof second === 'string' &&
      first.replace(/\r\n/g, '\n') === second.replace(/\r\n/g, '\n');
  }
  const mark = parseMark(first);
  return mark !== null && mark === parseMark(second);
};

const validatePanelRows = (rows, cadets, interviewColumns, errors) => {
  const savedPanel = rows.some(({ original }) => !original) ? getInterviewPanel(cadets) : [];
  const edits = [];
  for (const row of rows) {
    if (isEmpty(row.name) && isEmpty(row.designation)) continue;
    if (typeof row.name !== 'string' || !row.name.trim()) {
      errors.push({ row: row.number, field: 'Interviewer Name', message: 'Enter the interviewer’s name as plain text.' });
      continue;
    }
    if (!isEmpty(row.designation) && typeof row.designation !== 'string') {
      errors.push({ row: row.number, field: 'Designation', message: 'Enter the designation as plain text.' });
      continue;
    }
    const name = normalizeInterviewerName(row.name);
    const designation = row.designation?.trim() || '';
    const original = row.original || savedPanel.find((member) => member.name.toLowerCase() === name.toLowerCase());
    if (typeof original?.name === 'string' && original.name.toLowerCase() === name.toLowerCase() &&
      (!designation || designation === original.designation)) continue;
    if (!interviewColumns.has('interviewers') || !interviewColumns.has('panel_members')) {
      errors.push({ row: row.number, field: 'Interviewer Name', message: 'Interviewer import is unavailable on this installation.' });
      continue;
    }
    edits.push({ name, designation, row: row.number });
  }
  return edits;
};

const mergePanelEdits = (cadet, edits, updates, errors) => {
  if (!edits.length) return;
  const interviewers = readCadetInterviewers(cadet);
  const byName = new Map(interviewers.map((member) => [member.name.toLowerCase(), member]));
  let changed = false;
  for (const { name, designation } of edits) {
    const existing = byName.get(name.toLowerCase());
    if (!existing) {
      const member = { name, designation };
      interviewers.push(member);
      byName.set(name.toLowerCase(), member);
      changed = true;
    } else if (designation && existing.designation !== designation) {
      existing.designation = designation;
      changed = true;
    }
  }
  if (!changed) return;
  const panelMembers = interviewers.map(({ name }) => name).join(', ');
  if (Buffer.byteLength(panelMembers) > 65535) {
    errors.push({ row: edits[0].row, field: 'Interviewer Name', message: 'The interviewer names are too long to save.' });
    return;
  }
  updates.interviewers = JSON.stringify(interviewers);
  updates.panel_members = panelMembers;
};

const validateRows = ({ rows, originals, panelRows, queue, workbookFields, dateEdit, originalDates }, cadets, schema) => {
  const cadetsById = new Map(cadets.map((cadet) => [normalizeId(cadet.cadet_unique_id || cadet.id), cadet]));
  const seen = new Map();
  const errors = [];
  const panelEdits = validatePanelRows(panelRows, cadets, schema.interviews, errors);
  const queueLabel = queue === 'interview' ? 'Interview Queue' : 'Assessment Queue';
  const changes = [];
  const addError = (row, field, message) => errors.push({ row: row.number, field, message });

  for (const row of rows) {
    const id = normalizeId(row.id);
    if (!id) {
      addError(row, 'Cadet ID', 'Use the Cadet ID from the downloaded workbook.');
      continue;
    }
    if (seen.has(id)) {
      addError(row, 'Cadet ID', `Duplicate Cadet ID. It also appears on row ${seen.get(id)}.`);
      continue;
    }
    seen.set(id, row.number);
    const cadet = cadetsById.get(id);
    if (!cadet) {
      addError(row, 'Cadet ID', `Cadet is outside this drive’s current ${queueLabel}.`);
      continue;
    }
    const original = originals?.get(id);
    if (originals && !original) {
      addError(row, 'Cadet ID', 'Cadet was absent from this download. Download a fresh workbook.');
      continue;
    }

    const storedParameters = readInterviewJson(cadet.interview_scores);
    const parameters = storedParameters && typeof storedParameters === 'object' && !Array.isArray(storedParameters)
      ? { ...storedParameters } : {};
    const updates = { cadets: {}, assessments: {}, interviews: {} };
    if (dateEdit) {
      const savedDates = originalDates?.get(id);
      queueDate.fields.forEach(([table, key, label], index) => {
        const current = parseQueueDate(cadet[key]);
        if (current === dateEdit.date) return;
        if (!schema[table].has(key)) {
          addError(dateEdit, label, 'This field is unavailable for import on this installation.');
        } else if (savedDates && current !== savedDates[index]) {
          addError(row, label, `The date changed after download. Download a fresh workbook and reapply the date from row ${dateEdit.number}.`);
        } else {
          updates[table][key] = dateEdit.date;
        }
      });
    }
    let parameterChanged = false;
    workbookFields.forEach(({ label, table, key, source, kind }, index) => {
      const value = row.values[index];
      if (isEmpty(value)) return;
      const decision = kind === 'decision' ? parseAssessmentDecision(value) : null;
      if (kind === 'decision' && decision === null) {
        addError(row, label, 'Choose Yes or No for Mark for Interview.');
        return;
      }
      const outcome = kind === 'interview-decision' ? parseInterviewDecision(value) : null;
      if (kind === 'interview-decision' && outcome === null) {
        addError(row, label, 'Choose Selected (Advance to Medical), Waitlisted, or Release.');
        return;
      }
      const current = kind === 'parameter' ? parameters[key] : cadet[source];
      if (valuesMatch(value, current, kind)) {
        // Older imports could store Yes or No while leaving the assessment Pending.
        if (kind === 'decision' && ['', 'pending'].includes(normalizeHeading(cadet.assessment_status))) {
          updates.assessments.status = 'pass';
        }
        return;
      }
      if (original && valuesMatch(value, original[index], kind)) return;
      const column = kind === 'parameter' ? 'evaluation_parameters' : key;
      if (!schema[table].has(column)) {
        addError(row, label, 'This field is unavailable for import on this installation.');
        return;
      }
      const normalized = kind === 'interview-decision' ? outcome : kind === 'decision' ? decision : kind === 'text'
        ? (typeof value === 'string' && Buffer.byteLength(value) <= 65535 ? value : null)
        : parseMark(value);
      if (normalized === null) {
        addError(row, label, kind === 'text' ? 'Enter plain text that fits in the remarks field.' : 'Enter a number from 0 to 100.');
        return;
      }
      if (original && !valuesMatch(current, original[index], kind)) {
        addError(row, label, 'This value changed after download. Download a fresh workbook and reapply your edit.');
        return;
      }
      if (kind === 'parameter') {
        parameters[key] = normalized;
        parameterChanged = true;
      } else {
        updates[table][key] = normalized;
        if (kind === 'decision') updates.assessments.status = 'pass';
      }
    });
    const assessment = updates.assessments;
    if (schema.assessments.has('calculated_score') &&
      ['ces_test', 'english_test', 'essay_writing_mark'].some((key) => Object.hasOwn(assessment, key))) {
      assessment.calculated_score = getAssessmentScore({ ...cadet, ...assessment });
    }
    if (parameterChanged) updates.interviews.evaluation_parameters = JSON.stringify(parameters);
    if (schema.interviews.has('total_score') && (parameterChanged || updates.interviews.evaluation_score !== undefined)) {
      updates.interviews.total_score = getInterviewTotal(
        parameters,
        updates.interviews.evaluation_score ?? cadet.interview_score,
      );
    }
    if (updates.interviews.final_decision) {
      const workflow = buildInterviewOutcomeUpdate(updates.interviews.final_decision);
      for (const [key, value] of Object.entries(workflow)) {
        if (schema.cadets.has(key)) updates.cadets[key] = value;
      }
    }
    mergePanelEdits(cadet, panelEdits, updates.interviews, errors);
    if (Object.values(updates).some((patch) => Object.keys(patch).length)) changes.push({ cadet, updates });
  }
  return { changes, errors };
};

const saveChanges = async (connection, changes) => {
  for (const { cadet, updates } of changes) {
    const ids = { cadets: cadet.id, assessments: cadet.assessment_id, interviews: cadet.interview_id };
    for (const [table, patch] of Object.entries(updates)) {
      if (!Object.keys(patch).length) continue;
      if (ids[table]) {
        await connection.query('UPDATE ?? SET ? WHERE id = ?', [table, patch, ids[table]]);
      } else {
        const record = { ...patch, id: uuid(), cadet_id: cadet.id };
        if (table === 'assessments' && record.status === undefined) record.status = null;
        await connection.query('INSERT INTO ?? SET ?', [table, record]);
      }
    }
  }
};

const importAssessmentQueueWorkbook = async (driveId, buffer) => {
  const parsed = await parseImportWorkbook(buffer, driveId);
  const tables = ['cadets', 'assessments', 'interviews'];
  const schema = Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await getTableColumns(table)])));
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[drive]] = await connection.query('SELECT id FROM recruitment_drives WHERE id = ? FOR UPDATE', [driveId]);
    if (!drive) throw new AssessmentImportError('Recruitment drive not found.', 404);
    const cadets = await cadetDao.getDriveAssessmentExportCadets(driveId, { connection, queue: parsed.queue });
    const { changes, errors } = validateRows(parsed, cadets, schema);
    if (errors.length) throw new AssessmentImportError('Fix the Excel row errors and upload the file again.', 422, errors);
    await saveChanges(connection, changes);
    await connection.commit();
    return { updated: changes.length, skipped: parsed.rows.length - changes.length };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = { AssessmentImportError, importAssessmentQueueWorkbook };
