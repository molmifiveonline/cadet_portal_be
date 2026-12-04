const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ExcelJS = require('exceljs');
const { buildAssessmentQueueWorkbook } = require('../src/services/assessmentQueueWorkbook');
const fieldModule = require('../src/services/assessmentQueueFields');

const drive = { id: 'drive-1', year: 2026 };
const cadets = [
  { id: 'one', cadet_unique_id: '2026-0001', name_as_in_indos_cert: 'One', assessment_id: 'assessment-1', interview_id: 'interview-1', english_test: '80', ces_test: '70', interview_scores: { appearance: 75, communication: 81 } },
  { id: 'two', cadet_unique_id: '2026-0002', name_as_in_indos_cert: 'Two' },
];

const editWorkbook = async (edit, exportedCadets = cadets, queue = 'assessment') => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await buildAssessmentQueueWorkbook(drive, exportedCadets, queue));
  edit(workbook.worksheets[0], workbook);
  return workbook.xlsx.writeBuffer();
};

const setup = (current = cadets, expectedQueue = 'assessment') => {
  const events = [];
  const connection = {
    async beginTransaction() { events.push('begin'); },
    async query(sql, args) {
      if (sql.startsWith('SELECT id FROM recruitment_drives')) return [[drive]];
      events.push([sql, args]);
      return [{}];
    },
    async commit() { events.push('commit'); },
    async rollback() { events.push('rollback'); },
    release() { events.push('release'); },
  };
  const mocks = {
    exceljs: ExcelJS,
    uuid: { v4: () => 'new-id' },
    '../config/database': { async getConnection() { return connection; } },
    '../dao/cadetDao': { async getDriveAssessmentExportCadets(id, { connection: transaction, queue }) {
      assert.equal(id, drive.id);
      assert.equal(transaction, connection);
      assert.equal(queue, expectedQueue);
      return current;
    } },
    './assessmentQueueFields': fieldModule,
    './assessmentScoreService': require('../src/services/assessmentScoreService'),
    './interviewScoreService': require('../src/services/interviewScoreService'),
    './recruitmentWorkflowService': require('../src/services/recruitmentWorkflowService'),
    './schemaCompatibilityService': { async getTableColumns(table) {
      const columns = fieldModule.fields.filter((field) => field.table === table)
        .map((field) => field.kind === 'parameter' ? 'evaluation_parameters' : field.key);
      if (table === 'assessments') columns.push('calculated_score', 'assessment_date');
      if (table === 'interviews') columns.push('interviewers', 'panel_members', 'total_score', 'interview_date');
      if (table === 'cadets') columns.push('workflow_phase', 'workflow_result', 'workflow_updated_at', 'rejection_stage', 'status');
      return new Set(columns);
    } },
  };
  const module = { exports: {} };
  const filename = path.join(__dirname, '../src/services/assessmentQueueImport.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, Buffer, require: (name) => mocks[name] }, { filename });
  return { importWorkbook: module.exports.importAssessmentQueueWorkbook, events };
};

test('imports only edited fields and preserves concurrent updates, zero and interview parameters', async () => {
  const { importWorkbook, events } = setup([{ ...cadets[0], english_test: '88' }, cadets[1]]);
  const buffer = await editWorkbook((sheet) => {
    sheet.getCell('R9').value = 0;
    sheet.getCell('V9').value = 84;
    sheet.getCell('O9').value = { formula: 'AVERAGE(G9:N9)', result: 80 };
    sheet.getCell('S9').value = { formula: 'SUM(O9:R9)', result: 24 };
    sheet.getCell('AA9').value = { formula: 'SUM(V9:Z9)', result: 42 };
    sheet.getCell('T10').value = 'New remark';
    sheet.getCell('AB9').value = { formula: 'SUM(AA9,S9)/80*100', result: 82.5 };
    sheet.getCell('AC9').value = { formula: '+AB9/80', result: 1.03125 };
    sheet.getCell('W13').value = 'Panel sign-off only';
  });
  const result = await importWorkbook(drive.id, buffer);
  assert.equal(result.updated, 2);
  assert.equal(result.skipped, 0);
  const writes = events.filter(Array.isArray).map(([, args]) => args);
  assert.deepEqual(writes.map(([table]) => table), ['assessments', 'interviews', 'assessments']);
  assert.deepEqual(Object.entries(writes[0][1]), [['ces_test', 0], ['calculated_score', 88]]);
  assert.deepEqual(JSON.parse(writes[1][1].evaluation_parameters), { appearance: 84, communication: 81 });
  assert.equal(writes[1][1].total_score, 165);
  assert.equal(writes[2][1].status, null);
  assert.equal(Object.hasOwn(writes[2][1], 'calculated_score'), false);
  assert.equal(writes[2][1].cadet_id, 'two');
  assert.deepEqual(events.slice(-2), ['commit', 'release']);
});

test('imports edited interviewer names and designations into the listed cadets’ panels', async () => {
  const first = { ...cadets[0], interviewers: [{ name: 'First Interviewer', designation: 'Captain' }] };
  const second = { ...cadets[1], interview_panel_members: 'Second Interviewer' };
  const { importWorkbook, events } = setup([first, second, { id: 'excluded' }]);
  const buffer = await editWorkbook((sheet) => {
    sheet.getCell('L12').value = 'Lead Captain';
    sheet.getCell('C14').value = 'Third Interviewer';
    sheet.getCell('L14').value = 'Training Manager';
  }, [first, second]);

  const result = await importWorkbook(drive.id, buffer);
  assert.equal(result.updated, 2);
  const [[updateSql, update], [insertSql, insert]] = events.filter(Array.isArray);
  assert.match(updateSql, /^UPDATE/);
  assert.equal(update[2], 'interview-1');
  assert.equal(update[1].panel_members, 'First Interviewer, Third Interviewer');
  assert.deepEqual(JSON.parse(update[1].interviewers), [
    { name: 'First Interviewer', designation: 'Lead Captain' },
    { name: 'Third Interviewer', designation: 'Training Manager' },
  ]);
  assert.match(insertSql, /^INSERT/);
  assert.equal(insert[1].cadet_id, 'two');
  assert.deepEqual(JSON.parse(insert[1].interviewers), [
    { name: 'Second Interviewer', designation: '' },
    { name: 'First Interviewer', designation: 'Lead Captain' },
    { name: 'Third Interviewer', designation: 'Training Manager' },
  ]);
});

test('rejects a designation without an interviewer name before saving the workbook', async () => {
  const { importWorkbook, events } = setup();
  const buffer = await editWorkbook((sheet) => {
    sheet.getCell('R9').value = 82;
    sheet.getCell('L12').value = 'Training Manager';
  });
  await assert.rejects(importWorkbook(drive.id, buffer), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.errors[0].row, 12);
    assert.equal(error.errors[0].field, 'Interviewer Name');
    return true;
  });
  assert.deepEqual(events, ['begin', 'rollback', 'release']);
});

test('returns sheet row errors and rolls back the entire workbook', async () => {
  const { importWorkbook, events } = setup([{ ...cadets[0], english_test: '88' }, cadets[1]]);
  const buffer = await editWorkbook((sheet) => {
    sheet.getCell('Q9').value = 82;
    sheet.getCell('R10').value = 'bad mark';
    sheet.getCell('P10').value = 103;
    sheet.getCell('C15').value = '2026-0002';
    sheet.getCell('C16').value = 'other-drive-cadet';
  });
  await assert.rejects(importWorkbook(drive.id, buffer), (error) => {
    assert.equal(error.status, 422);
    assert.deepEqual(Array.from(error.errors, ({ row, field }) => [row, field]), [
      [9, 'CES ENGLISH TEST'], [10, 'ESSAY WRITING (2)'], [10, 'CES TEST (3)'],
      [15, 'Cadet ID'], [16, 'Cadet ID'],
    ]);
    return true;
  });
  assert.deepEqual(events, ['begin', 'rollback', 'release']);
});

test('rejects a workbook for a different drive and supports earlier downloads', async () => {
  const { importWorkbook, events } = setup();
  const newer = await editWorkbook(() => {});
  await assert.rejects(importWorkbook('wrong-drive', newer), /different recruitment drive/);
  assert.deepEqual(events, []);

  const older = await editWorkbook((sheet, workbook) => {
    workbook.removeWorksheet(workbook.getWorksheet(fieldModule.snapshotSheetName).id);
    sheet.getCell('R9').value = 72;
    sheet.getCell('T9').value = '';
  });
  const result = await importWorkbook(drive.id, older);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(Object.entries(events.find(Array.isArray)[1][1]), [['ces_test', 72], ['calculated_score', 152]]);
});

test('reads the old column layout and snapshot without interpreting interview marks as decisions', async () => {
  const { importWorkbook, events } = setup(cadets);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Assessment Queue');
  const snapshot = workbook.addWorksheet(fieldModule.snapshotSheetName, { state: 'veryHidden' });
  const { legacyFields } = fieldModule;
  sheet.getCell('C6').value = 'Cadet ID';
  for (const { column, label } of legacyFields) {
    sheet.getCell(`${column}${label === 'REMARKS' ? 6 : 7}`).value = label;
  }
  snapshot.getCell('A1').value = drive.id;
  snapshot.getCell('B1').value = 'assessment';
  sheet.getCell('C9').value = cadets[0].cadet_unique_id;
  snapshot.addRow([cadets[0].cadet_unique_id, ...legacyFields.map(({ column, source, key, kind }) => {
    const value = kind === 'parameter' ? cadets[0].interview_scores?.[key] : cadets[0][source];
    sheet.getCell(`${column}9`).value = value ?? null;
    return value ?? null;
  })]);
  sheet.getCell('U9').value = 82;

  const result = await importWorkbook(drive.id, await workbook.xlsx.writeBuffer());
  assert.equal(result.updated, 1);
  const [[, [table, update]]] = events.filter(Array.isArray);
  assert.equal(table, 'interviews');
  assert.equal(JSON.parse(update.evaluation_parameters).appearance, 82);
});

test('saves both assessment decisions as passed without changing interview records', async () => {
  const existing = [{ ...cadets[0], mark_for_interview: 0 }, { ...cadets[1], mark_for_interview: null }];
  const { importWorkbook, events } = setup(existing);
  const workbook = await editWorkbook((sheet) => {
    sheet.getCell('U9').value = 'Yes';
    sheet.getCell('U10').value = 'No';
  }, existing);
  const result = await importWorkbook(drive.id, workbook);
  assert.equal(result.updated, 2);
  const writes = events.filter(Array.isArray).map(([, [table, update]]) => [table, update]);
  assert.deepEqual(writes.map(([table, update]) => [table, update.mark_for_interview, update.status]), [
    ['assessments', 1, 'pass'], ['assessments', 0, 'pass'],
  ]);
});

test('reimport fixes a previously saved pending decision and preserves an untouched failed result', async () => {
  const existing = [
    { ...cadets[0], mark_for_interview: 1, assessment_status: null },
    { ...cadets[1], assessment_id: 'assessment-2', mark_for_interview: 0, assessment_status: 'fail' },
  ];
  const { importWorkbook, events } = setup(existing);
  const workbook = await editWorkbook(() => {}, existing);
  const result = await importWorkbook(drive.id, workbook);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 1);
  const writes = events.filter(Array.isArray).map(([, args]) => args);
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['assessments', { status: 'pass' }, 'assessment-1']]);
});

test('applies the footer date to both records for every cadet from either queue', async () => {
  const expected = '2026-12-04';
  for (const [queue, value] of [['assessment', new Date(`${expected}T00:00:00.000Z`)], ['interview', '04/12/2026']]) {
    const { importWorkbook, events } = setup(cadets, queue);
    const buffer = await editWorkbook((sheet) => { sheet.getCell('AE14').value = value; }, cadets, queue);
    assert.equal((await importWorkbook(drive.id, buffer)).updated, 2);
    const writes = events.filter(Array.isArray).map(([, [table, patch]]) => [table, patch.assessment_date || patch.interview_date]);
    assert.deepEqual(writes, [['assessments', expected], ['interviews', expected], ['assessments', expected], ['interviews', expected]]);
  }
});

test('prefills a shared date and leaves saved dates alone when the footer is untouched or blank', async () => {
  const date = '2026-12-04';
  const exported = cadets.map((cadet) => ({ ...cadet, assessment_date: date, interview_date: date }));
  const current = [{ ...exported[0], interview_date: '2026-12-05' }, exported[1]];
  const { importWorkbook, events } = setup(current);
  for (const clear of [false, true]) {
    const buffer = await editWorkbook((sheet) => {
      const footer = sheet.getCell('AE14');
      assert.equal(footer.value.toISOString(), `${date}T00:00:00.000Z`);
      if (clear) footer.value = null;
    }, exported);
    assert.equal((await importWorkbook(drive.id, buffer)).updated, 0);
  }
  assert.equal(events.filter(Array.isArray).length, 0);
});

test('reports invalid dates on the footer row and protects a date saved after download', async () => {
  const current = [{ ...cadets[0], interview_date: '2026-12-05' }, cadets[1]];
  const { importWorkbook, events } = setup(current);
  const invalid = await editWorkbook((sheet) => { sheet.getCell('AE14').value = '31-02-2026'; });
  await assert.rejects(importWorkbook(drive.id, invalid), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.errors[0].row, 14);
    assert.equal(error.errors[0].field, 'Date');
    return true;
  });
  const edited = await editWorkbook((sheet) => { sheet.getCell('AE14').value = '2026-12-04'; });
  await assert.rejects(importWorkbook(drive.id, edited), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.errors[0].row, 9);
    assert.equal(error.errors[0].field, 'Interview Date');
    return true;
  });
  assert.deepEqual(events, ['begin', 'rollback', 'release']);
});

test('rejects an invalid decision and preserves a decision changed since an untouched download', async () => {
  const exported = [{ ...cadets[0], mark_for_interview: 1 }, cadets[1]];
  const current = [{ ...cadets[0], mark_for_interview: 0 }, cadets[1]];
  const { importWorkbook, events } = setup(current);
  const bad = await editWorkbook((sheet) => { sheet.getCell('U10').value = 'Maybe'; }, exported);
  await assert.rejects(importWorkbook(drive.id, bad), (error) => {
    assert.equal(error.status, 422);
    assert.deepEqual(Array.from(error.errors, ({ row, field }) => [row, field]), [[10, 'Assessment Decision']]);
    return true;
  });
  const untouched = await editWorkbook(() => {}, exported);
  assert.equal((await importWorkbook(drive.id, untouched)).updated, 0);
  assert.equal(events.filter(Array.isArray).length, 0);
});

test('imports interview workbook edits within the Interview Queue for the selected drive', async () => {
  const cadet = {
    ...cadets[0],
    ces_test_2: '12',
    interview_scores: { appearance: 75, communication: 81, conduct_manners: 60, general_questions: 85 },
  };
  const { importWorkbook, events } = setup([cadet], 'interview');
  const buffer = await editWorkbook((sheet) => {
    assert.equal(sheet.getCell('V9').value, 75);
    sheet.getCell('P9').value = 6;
    sheet.getCell('U9').value = 'No';
    sheet.getCell('Z9').value = 90;
    assert.equal(sheet.getCell('AA9').formula, 'SUM(V9:Z9)');
    sheet.getCell('AA9').value = 500;
    sheet.getCell('AD9').value = 'Panel feedback';
  }, [cadet], 'interview');

  const result = await importWorkbook(drive.id, buffer);
  assert.equal(result.updated, 1);
  const [[, assessmentWrite], [, [table, patch, id]]] = events.filter(Array.isArray);
  assert.equal(assessmentWrite[0], 'assessments');
  assert.equal(assessmentWrite[1].essay_writing_mark, 6);
  assert.equal(assessmentWrite[1].mark_for_interview, 0);
  assert.equal(assessmentWrite[1].status, 'pass');
  assert.equal(assessmentWrite[1].calculated_score, 98);
  assert.equal(table, 'interviews');
  assert.equal(id, 'interview-1');
  assert.equal(patch.evaluation_score, 90);
  assert.equal(patch.total_score, 391);
  assert.equal(patch.remarks, 'Panel feedback');
});

test('reports cadets outside the Interview Queue by row and rolls back the upload', async () => {
  const { importWorkbook, events } = setup([cadets[0]], 'interview');
  const buffer = await editWorkbook((sheet) => {
    sheet.getCell('Z9').value = 90;
  }, cadets, 'interview');

  await assert.rejects(importWorkbook(drive.id, buffer), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.errors[0].row, 10);
    assert.equal(error.errors[0].field, 'Cadet ID');
    assert.match(error.errors[0].message, /current Interview Queue/);
    return true;
  });
  assert.deepEqual(events, ['begin', 'rollback', 'release']);
});

test('imports the previous workbook layout containing Assessment Decision alone', async () => {
  const existing = [{ ...cadets[0], mark_for_interview: 0, interview_final_decision: 'waitlisted' }];
  const { importWorkbook, events } = setup(existing);
  const buffer = await editWorkbook((sheet, workbook) => {
    sheet.getCell('AJ6').value = null;
    sheet.getCell('AJ9').value = null;
    sheet.getCell('U9').value = 'Yes';
    const snapshot = workbook.getWorksheet(fieldModule.snapshotSheetName);
    // The prior layout ended its snapshot values immediately before Interview Decision.
    snapshot.getRow(1).splice(fieldModule.panelSnapshotColumn - 1, 1);
    snapshot.getRow(2).splice(fieldModule.panelSnapshotColumn - 1, 1);
  }, existing);
  assert.equal((await importWorkbook(drive.id, buffer)).updated, 1);
  const [[, [table, patch]]] = events.filter(Array.isArray);
  assert.equal(table, 'assessments');
  assert.equal(patch.mark_for_interview, 1);
});

test('saves each Interview Decision and applies the Interview form workflow', async () => {
  const existing = [
    { ...cadets[0], interview_final_decision: 'Pending' },
    { ...cadets[1], interview_id: 'interview-2', interview_final_decision: 'Pending' },
    { id: 'three', cadet_unique_id: '2026-0003', name_as_in_indos_cert: 'Three', interview_id: 'interview-3', interview_final_decision: 'Pending' },
  ];
  const { importWorkbook, events } = setup(existing, 'interview');
  const buffer = await editWorkbook((sheet) => {
    for (const row of [9, 10, 11]) assert.equal(sheet.getCell(`AJ${row}`).value, null);
    sheet.getCell('AJ9').value = 'Selected (Advance to Medical)';
    sheet.getCell('AJ10').value = 'Waitlisted';
    sheet.getCell('AJ11').value = 'Release';
  }, existing, 'interview');
  assert.equal((await importWorkbook(drive.id, buffer)).updated, 3);
  const writes = events.filter(Array.isArray).map(([, args]) => args);
  assert.deepEqual(writes.filter(([table]) => table === 'interviews').map(([, patch]) => patch.final_decision), [
    'selected', 'waitlisted', 'rejected',
  ]);
  assert.deepEqual(writes.filter(([table]) => table === 'cadets').map(([, patch]) => [
    patch.workflow_phase, patch.workflow_result, patch.rejection_stage, patch.status,
  ]), [
    ['medical', 'queued', null, 'Selected'],
    ['interview', 'waitlisted', null, 'Interviewed'],
    ['rejected', 'failed', 'interview', 'Rejected'],
  ]);
});

test('reports invalid and stale Interview Decisions by row and preserves saved outcomes from blank cells', async () => {
  const exported = [{ ...cadets[0], interview_final_decision: 'waitlisted' }, cadets[1]];
  const current = [{ ...cadets[0], interview_final_decision: 'selected' }, cadets[1]];
  const { importWorkbook, events } = setup(current);
  const invalid = await editWorkbook((sheet) => {
    sheet.getCell('AJ9').value = 'Release';
    sheet.getCell('AJ10').value = 'Unknown outcome';
  }, exported);
  await assert.rejects(importWorkbook(drive.id, invalid), (error) => {
    assert.equal(error.status, 422);
    assert.deepEqual(Array.from(error.errors, ({ row, field }) => [row, field]), [
      [9, 'Interview Decision'], [10, 'Interview Decision'],
    ]);
    assert.match(error.errors[0].message, /changed after download/);
    return true;
  });
  const blank = await editWorkbook((sheet) => { sheet.getCell('AJ9').value = null; }, exported);
  assert.equal((await importWorkbook(drive.id, blank)).updated, 0);
  assert.equal(events.filter(Array.isArray).length, 0);
});
