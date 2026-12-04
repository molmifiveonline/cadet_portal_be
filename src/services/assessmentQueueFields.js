const { readInterviewJson } = require('./interviewScoreService');

const queueDate = {
  label: 'DATE :', labelColumn: 'AD', valueColumn: 'AE', snapshotHeading: 'Shared date',
  fields: [
    ['assessments', 'assessment_date', 'Assessment Date'],
    ['interviews', 'interview_date', 'Interview Date'],
  ],
};

const parseQueueDate = (value, date1904 = false) => {
  let isoDate;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    isoDate = value.toISOString().slice(0, 10);
  } else if (typeof value === 'number' && Number.isInteger(value)) {
    if (value < (date1904 ? 0 : 1) || value > 2958465 || (!date1904 && value === 60)) return null;
    const offset = date1904 ? 24107 : value < 60 ? 25568 : 25569;
    isoDate = new Date((value - offset) * 86400000).toISOString().slice(0, 10);
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      isoDate = text;
    } else {
      const match = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(text);
      if (match) isoDate = `${match[4]}-${match[3].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
    }
  }
  if (!isoDate || isoDate < '1900-01-01' || isoDate > '9999-12-31') return null;
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === isoDate ? isoDate : null;
};

const assessmentDecision = { column: 'U', label: 'Assessment Decision', options: ['Yes', 'No'] };
const interviewDecision = {
  column: 'AJ',
  label: 'Interview Decision',
  options: [
    { value: 'selected', label: 'Selected (Advance to Medical)' },
    { value: 'waitlisted', label: 'Waitlisted' },
    { value: 'rejected', label: 'Release' },
  ],
};

const fields = [
  ['D', 'S.S.C%', 'cadets', 'tenth_avg_percentage'],
  ['F', 'PCM%   (HSC)', 'cadets', 'twelfth_pcm_avg_percentage'],
  ...Array.from('GHIJKLMN', (column, index) => [
    column, `${index + 1}${['st', 'nd', 'rd'][index] || 'th'} SEM`,
    'cadets', `imu_sem_${index + 1}_percentage`,
  ]),
  ['O', 'AVERAGE (1)', 'cadets', 'imu_avg_all_semester_percentage', undefined, 'calculated'],
  ['P', 'ESSAY WRITING (2)', 'assessments', 'essay_writing_mark'],
  ['Q', 'CES ENGLISH TEST', 'assessments', 'english_test'],
  ['R', 'CES TEST (3)', 'assessments', 'ces_test'],
  ['T', 'Assessment Remarks', 'assessments', 'remarks', 'assessment_remarks', 'text'],
  [assessmentDecision.column, assessmentDecision.label, 'assessments', 'mark_for_interview', undefined, 'decision', null],
  ['V', 'Apperance (4)', 'interviews', 'appearance', null, 'parameter', 'U'],
  ['W', 'Communication (5)', 'interviews', 'communication', null, 'parameter', 'V'],
  ['X', 'Conduct / Manners (6)', 'interviews', 'conduct_manners', null, 'parameter', 'W'],
  ['Y', 'General Que. (7)', 'interviews', 'general_questions', null, 'parameter', 'X'],
  ['Z', 'Interviewers Score (8)', 'interviews', 'evaluation_score', 'interview_score', 'mark', 'Y'],
  ['AD', 'REMARKS', 'interviews', 'remarks', 'interview_remarks', 'text', 'AC'],
  [interviewDecision.column, interviewDecision.label, 'interviews', 'final_decision', 'interview_final_decision', 'interview-decision', null],
].map(([column, label, table, key, source = key, kind = 'mark', legacyColumn = column]) => ({
  column, label, table, key, source, kind, legacyColumn,
}));
const legacyFields = fields.filter(({ legacyColumn }) => legacyColumn)
  .map((field) => ({ ...field, column: field.legacyColumn }));
const assessmentDecisionFields = fields.filter(({ kind }) => kind !== 'interview-decision');

const parseAssessmentDecision = (value) => {
  if (typeof value !== 'string') return null;
  const index = assessmentDecision.options.findIndex((option) => option.toLowerCase() === value.trim().toLowerCase());
  return index < 0 ? null : 1 - index;
};

const readStoredAssessmentDecision = (value) => {
  if (value === 1 || value === '1' || value === true) return 1;
  if (value === 0 || value === '0' || value === false) return 0;
  return parseAssessmentDecision(value);
};

const parseInterviewDecision = (value) => {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, ' ').toLowerCase();
  if (text === 'selected (advanced to medical)') return 'selected';
  return interviewDecision.options.find((option) =>
    option.value === text || option.label.toLowerCase() === text)?.value ?? null;
};

const readStoredInterviewDecision = (value) => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (text === 'pass') return 'selected';
  if (text === 'fail') return 'rejected';
  return parseInterviewDecision(value);
};

const snapshotSheetName = '_Assessment Export';
const firstCadetRow = 9;
const panelSnapshotColumn = fields.length + 2;
const panelSnapshotHeading = 'Interviewer name';

const normalizeInterviewerName = (name) => name.trim().replace(/\s+/g, ' ');

const readCadetInterviewers = (cadet) => {
  const stored = readInterviewJson(cadet.interviewers);
  const named = Array.isArray(stored)
    ? stored.filter((member) => typeof member?.name === 'string' && member.name.trim())
    : [];
  const members = named.length
    ? named
    : (cadet.interview_panel_members || '').split(',').map((name) => ({ name }));

  return members.filter(({ name }) => name.trim()).map((member) => ({
    ...member,
    name: normalizeInterviewerName(member.name),
    designation: typeof member.designation === 'string' ? member.designation.trim() : '',
  }));
};

const getInterviewPanel = (cadets) => {
  const panel = new Map();
  for (const cadet of cadets) {
    for (const { name, designation } of readCadetInterviewers(cadet)) {
      const key = name.toLowerCase();
      const existing = panel.get(key);
      if (!existing) panel.set(key, { name, designation });
      else if (!existing.designation) existing.designation = designation;
    }
  }
  return [...panel.values()];
};

module.exports = {
  fields, legacyFields, assessmentDecisionFields, firstCadetRow, snapshotSheetName, panelSnapshotColumn, panelSnapshotHeading,
  queueDate, parseQueueDate,
  assessmentDecision, parseAssessmentDecision, readStoredAssessmentDecision,
  interviewDecision, parseInterviewDecision, readStoredInterviewDecision,
  readInterviewJson, normalizeInterviewerName, readCadetInterviewers, getInterviewPanel,
};

