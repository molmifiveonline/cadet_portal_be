const assert = require('node:assert/strict');
const test = require('node:test');
const ExcelJS = require('exceljs');
const { buildAssessmentQueueWorkbook, getAssessmentQueueFilename } = require('../src/services/assessmentQueueWorkbook');

test('assessment export preserves the template and formats rows beyond the demo', async () => {
  const drive = { drive_name: 'Engine Drive', institute_name: 'Test Institute', course_type: 'Engine', year: 2026 };
  const cadets = Array.from({ length: 30 }, (_, index) => ({
    id: `internal-${index}`,
    cadet_unique_id: `2026-${String(index).padStart(4, '0')}`,
    name_as_in_indos_cert: `Candidate ${index}`,
    tenth_avg_percentage: '75.50',
    imu_sem_8_percentage: '73',
    ces_test: '0',
    ces_test_2: '15',
    assessment_remarks: 'Assessment note',
    interview_scores: '{"appearance": 80, "general_questions": 65}',
    interview_remarks: 'Interview note',
  }));
  Object.assign(cadets[0], {
    mark_for_interview: 1,
    interview_final_decision: 'selected',
    imu_sem_1_percentage: '87%',
    essay_writing_mark: '7',
    english_test: '99',
    ces_test: '9',
    interview_scores: { appearance: 80, communication: 0, conduct_manners: 55, general_questions: 65 },
    twelfth_std_physics: '80%',
    twelfth_std_chemistry: '90',
    twelfth_std_maths: '0',
    twelfth_std_english: '91',
    twelfth_pcm_avg_percentage: '75',
    interview_score: '82.50',
    interview_panel_members: 'Panel Member One',
  });
  Object.assign(cadets[1], {
    mark_for_interview: '0',
    interview_final_decision: 'waitlisted',
    imu_sem_1_percentage: '0',
    essay_writing_mark: 0,
    twelfth_std_english: '85%',
    twelfth_pcm_avg_percentage: '72.5%',
    interviewers: '[{"name":"panel member one","designation":"Captain"},{"name":"Panel Member Two","designation":"Training Manager"}]',
  });
  delete cadets[2].imu_sem_8_percentage;
  delete cadets[2].ces_test;
  [8, 9, 7, 8, 9, 7].forEach((mark, index) => {
    cadets[3][`imu_sem_${index + 1}_percentage`] = mark;
  });
  delete cadets[3].imu_sem_8_percentage;
  Object.assign(cadets[29], {
    interview_final_decision: 'rejected',
    twelfth_std_english: 'N/A',
    twelfth_pcm_avg_percentage: '72.5',
    interview_score: 0,
    interviewers: 'invalid JSON',
    interview_panel_members: 'Panel Member Three',
  });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await buildAssessmentQueueWorkbook(drive, cadets));
  const [sheet] = workbook.worksheets;
  assert.equal(sheet.name, 'Assessment Queue');
  assert.ok(sheet.views.every(({ style }) => !style || style === 'normal'));
  assert.equal(workbook.getWorksheet('_Assessment Export').state, 'veryHidden');
  assert.equal(sheet.getCell('A1').value, 'Engine Drive · Engine');
  assert.match(sheet.getCell('A3').value, /Test Institute$/);
  assert.match(sheet.getCell('A5').value, /2026$/);
  assert.equal(sheet.getCell('R7').value, 'CES TEST (3)');
  assert.equal(sheet.getCell('T7').value, 'Assessment Remarks');
  assert.equal(sheet.getCell('U7').value, 'Assessment Decision');
  assert.equal(sheet.getCell('V6').value, 'INTERVIEW MARKS');
  assert.equal(sheet.getCell('AJ6').value, 'Interview Decision');
  assert.equal(sheet.getCell('AJ8').master.address, 'AJ6');
  assert.equal(sheet.getCell('AJ9').value, 'Selected (Advance to Medical)');
  assert.equal(sheet.getCell('AJ10').value, 'Waitlisted');
  assert.equal(sheet.getCell('AJ11').value, null);
  assert.equal(sheet.getCell('AJ38').value, 'Release');
  assert.deepEqual(sheet.getCell('AJ38').dataValidation.formulae, ['"Selected (Advance to Medical),Waitlisted,Release"']);
  assert.equal(sheet.getCell('U9').value, 'Yes');
  assert.equal(sheet.getCell('U10').value, 'No');
  assert.equal(sheet.getCell('U11').value, null);
  assert.deepEqual(sheet.getCell('U9').dataValidation.formulae, ['"Yes,No"']);
  assert.deepEqual(sheet.getCell('U38').dataValidation.formulae, ['"Yes,No"']);
  assert.equal(sheet.getCell('D7').alignment.textRotation, 90);
  assert.equal(sheet.getCell('E7').value, 'H.S.C%');
  assert.equal(sheet.getCell('E9').value, 65.25);
  assert.equal(sheet.getCell('E10').value, 75.63);
  assert.equal(sheet.getCell('E38').value, null);
  assert.equal(sheet.getCell('E10').numFmt, '0.00');
  assert.equal(sheet.getCell('G9').value, 87);
  assert.equal(sheet.getCell('O9').formula, 'IF(COUNT(G9:N9)=0,"",AVERAGE(G9:N9))');
  assert.equal(sheet.getCell('O9').result, 80);
  assert.equal(sheet.getCell('O10').result, 36.5);
  assert.equal(String(sheet.getCell('O11').result ?? ''), '');
  assert.equal(sheet.getCell('O12').result, 8);
  assert.equal(sheet.getCell('S9').formula, 'SUM(O9:R9)');
  assert.equal(sheet.getCell('S9').result, 195);
  assert.equal(sheet.getCell('S10').result, 36.5);
  assert.equal(sheet.getCell('S11').result, 0);
  assert.equal(sheet.getCell('S38').formula, 'SUM(O38:R38)');
  assert.equal(sheet.getCell('S38').result, 73);
  assert.equal(sheet.getCell('AA9').formula, 'SUM(V9:Z9)');
  assert.equal(sheet.getCell('AA9').result, 282.5);
  assert.equal(sheet.getCell('AA10').result, 145);
  assert.equal(sheet.getCell('AB9').formula, 'SUM(AA9,S9)/80*100');
  assert.equal(sheet.getCell('AB9').result, 477.5 / 80 * 100);
  assert.equal(sheet.getCell('AC9').formula, '+AB9/80');
  assert.equal(sheet.getCell('AC9').result, (477.5 / 80 * 100) / 80);
  assert.equal(sheet.getCell('AC9').numFmt, '0.00%');
  assert.equal(sheet.getCell('AB38').result, 218 / 80 * 100);
  assert.equal(sheet.getCell('V7').alignment.textRotation, 90);
  assert.equal(sheet.getCell('Z7').value, 'Interviewers Score (8)');
  assert.equal(sheet.getCell('Z7').alignment.textRotation, 90);
  assert.equal(sheet.rowCount, 42);
  assert.equal(sheet.sheetProtection.sheet, true);
  assert.equal(sheet.pageSetup.printArea, 'A1:AJ42');
  assert.equal(sheet.getCell('B40').value, 'NAME OF 1ST INTERVIEWER :');
  assert.equal(sheet.getCell('B41').value, 'NAME OF 2ND INTERVIEWER :');
  assert.equal(sheet.getCell('B42').value, 'NAME OF 3RD INTERVIEWER :');
  assert.equal(sheet.getCell('J42').value, 'DESIGNATION :');
  for (const row of [40, 41, 42]) {
    assert.equal(sheet.getCell(`V${row}`).value, null);
    assert.equal(sheet.getCell(`W${row}`).isMerged, false);
  }
  assert.equal(sheet.getCell('AD42').value, 'DATE :');
  assert.equal(sheet.getCell('AE42').value, null);
  assert.equal(sheet.getCell('AE42').numFmt, 'dd-mm-yyyy');
  assert.equal(sheet.getCell('AE42').protection.locked, false);
  assert.equal(sheet.getCell('AE42').dataValidation.type, 'date');
  assert.equal(sheet.getCell('I40').master.address, 'C40');
  assert.equal(sheet.getCell('I41').master.address, 'C41');
  assert.equal(sheet.getCell('I42').master.address, 'C42');
  assert.equal(sheet.getCell('C40').value, 'Panel Member One');
  assert.equal(sheet.getCell('L40').value, 'Captain');
  assert.equal(sheet.getCell('C41').value, 'Panel Member Two');
  assert.equal(sheet.getCell('L41').value, 'Training Manager');
  assert.equal(sheet.getCell('C42').value, 'Panel Member Three');
  for (const address of ['L42', 'AE42']) {
    const cell = sheet.getCell(address);
    assert.equal(cell.value, null);
    assert.equal(cell.protection.locked, false);
  }
  assert.equal(sheet.getCell('C40').protection.locked, false);
  assert.equal(sheet.getCell('L40').protection.locked, false);
  assert.equal(sheet.getCell('Z9').value, 82.5);
  assert.equal(sheet.getCell('Z10').value, null);
  assert.equal(sheet.getCell('Z38').value, 0);

  for (const [row, index] of [[9, 0], [38, 29]]) {
    assert.equal(sheet.getCell(`B${row}`).value, `Candidate ${index}`);
    assert.equal(sheet.getCell(`C${row}`).value, cadets[index].cadet_unique_id);
    assert.equal(sheet.getCell(`D${row}`).value, 75.5);
    assert.equal(sheet.getCell(`N${row}`).value, 73);
    assert.equal(sheet.getCell(`R${row}`).value, Number(cadets[index].ces_test));
    assert.equal(sheet.getCell(`T${row}`).value, 'Assessment note');
    assert.equal(sheet.getCell(`V${row}`).value, 80);
    assert.equal(sheet.getCell(`AI${row}`).master.address, `AD${row}`);
    assert.equal(sheet.getCell(`AD${row}`).value, 'Interview note');
    sheet.getRow(row).eachCell({ includeEmpty: true }, (cell, column) => {
      assert.equal(cell.protection?.locked !== false, [2, 3, 5, 15, 19, 27, 28, 29].includes(column));
    });
  }
});

test('assessment export filename uses the institute and year', () => {
  assert.equal(
    getAssessmentQueueFilename({ institute_name: 'Maritime Institute / Mumbai', year: 2026 }),
    'Maritime Institute - Mumbai - 2026 - Assessment Queue.xlsx',
  );
});
