const path = require('node:path');
const ExcelJS = require('exceljs');
const {
  fields, firstCadetRow, snapshotSheetName, readInterviewJson,
  getInterviewPanel, panelSnapshotColumn, panelSnapshotHeading,
  assessmentDecision, readStoredAssessmentDecision,
  interviewDecision, readStoredInterviewDecision,
  queueDate, parseQueueDate,
} = require('./assessmentQueueFields');

const templatePath = path.join(__dirname, '../templates/assessment-queue.xlsx');
const lastColumn = 36;
const grandTotalMax = 80;

const getAssessmentQueueFilename = ({ institute_name, year }, queue = 'assessment') => {
  const institute = institute_name?.replace(/[<>:"/\\|?*\p{Cc}]/gu, '-').trim();
  const label = queue === 'interview' ? 'Interview Queue' : 'Assessment Queue';
  return [institute, year, label].filter(Boolean).join(' - ') + '.xlsx';
};

const addInterviewerFooter = (sheet, lastCadetRow, panel, sharedDate) => {
  sheet.getRow(lastCadetRow + 1).height = 11.25;
  const ordinals = ['1ST', '2ND', '3RD'];
  const rowCount = Math.max(ordinals.length, panel.length);

  for (let index = 0; index < rowCount; index += 1) {
    const row = lastCadetRow + 2 + index;
    sheet.getRow(row).height = 38.25;
    const member = panel[index];
    const nameLabel = ordinals[index]
      ? `NAME OF ${ordinals[index]} INTERVIEWER :`
      : `NAME OF INTERVIEWER ${index + 1} :`;
    const fields = [
      ['B', 'B', nameLabel],
      ['C', 'I', member?.name],
      ['J', 'K', 'DESIGNATION :'],
      ['L', 'S', member?.designation || null],
    ];
    if (index === rowCount - 1) {
      fields.push([queueDate.labelColumn, queueDate.labelColumn, queueDate.label], [
        queueDate.valueColumn, 'AI', sharedDate ? new Date(`${sharedDate}T00:00:00.000Z`) : null,
      ]);
    }

    for (const [start, end, value] of fields) {
      if (start !== end) sheet.mergeCells(`${start}${row}:${end}${row}`);
      const cell = sheet.getCell(`${start}${row}`);
      cell.value = value ?? null;
      cell.font = { name: 'Arial Narrow', size: 10 };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      cell.protection = { locked: false };
    }
    if (index === rowCount - 1) {
      const dateCell = sheet.getCell(`${queueDate.valueColumn}${row}`);
      dateCell.numFmt = 'dd-mm-yyyy';
      dateCell.dataValidation = {
        type: 'date',
        operator: 'between',
        allowBlank: true,
        formulae: [new Date('1900-01-01T00:00:00.000Z'), new Date('9999-12-31T00:00:00.000Z')],
        showInputMessage: true,
        promptTitle: 'Assessment and Interview Date',
        prompt: 'Enter one date for the assessment and interview of all listed cadets.',
        showErrorMessage: true,
        errorStyle: 'stop',
        error: 'Enter a valid date in DD-MM-YYYY format.',
      };
    }
  }

  return lastCadetRow + 1 + rowCount;
};

const scoreCell = (value) => {
  if (value == null || String(value).trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : String(value);
};

const sumMarks = (marks) =>
  marks.reduce((total, mark) => typeof mark === 'number' ? total + mark : total, 0);

const readPercentage = (value) => {
  const text = String(value ?? '').trim().replace(/%$/, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const number = Number(text);
  return number <= 100 ? number : null;
};

const calculateHscPercentage = (cadet) => {
  const english = readPercentage(cadet.twelfth_std_english);
  if (english === null) return null;

  const pcmMarks = [
    cadet.twelfth_std_physics,
    cadet.twelfth_std_chemistry,
    cadet.twelfth_std_maths,
  ].map(readPercentage);
  const pcmAverage = readPercentage(cadet.twelfth_pcm_avg_percentage);
  const hasAllPcmMarks = pcmMarks.every((mark) => mark !== null);
  if (!hasAllPcmMarks && pcmAverage === null) return null;
  const pcmTotal = hasAllPcmMarks
    ? pcmMarks.reduce((sum, mark) => sum + mark, 0)
    : pcmAverage * 3;
  return Number(((pcmTotal + english) / 4).toFixed(2));
};

const setDecisionValidation = (cell, options, promptTitle) => {
  cell.dataValidation = {
    type: 'list',
    allowBlank: true,
    formulae: [`"${options.join(',')}"`],
    showInputMessage: true,
    promptTitle,
    prompt: 'Choose an option from the dropdown.',
    showErrorMessage: true,
    errorStyle: 'stop',
    errorTitle: 'Invalid decision',
    error: 'Choose an option from the dropdown.',
  };
};

const addInterviewDecisionColumn = (sheet) => {
  sheet.getColumn(interviewDecision.column).width = 32;
  const heading = sheet.getCell(`${interviewDecision.column}6`);
  heading.style = {
    ...sheet.getCell('AD6').style,
    border: {
      ...sheet.getCell('AD6').border,
      bottom: sheet.getCell('AD8').border.bottom,
      right: sheet.getCell('AI8').border.right,
    },
    alignment: { horizontal: 'center', vertical: 'middle', wrapText: true },
  };
  sheet.mergeCells(`${interviewDecision.column}6:${interviewDecision.column}8`);
  heading.value = interviewDecision.label;
  sheet.getCell(`${interviewDecision.column}${firstCadetRow}`).style = {
    ...sheet.getCell(`${assessmentDecision.column}${firstCadetRow}`).style,
    border: {
      ...sheet.getCell(`${assessmentDecision.column}${firstCadetRow}`).border,
      right: sheet.getCell(`AI${firstCadetRow}`).border.right,
    },
    alignment: { vertical: 'middle', wrapText: true },
    protection: { locked: false },
  };
};

const buildAssessmentQueueWorkbook = async (drive, cadets, queue = 'assessment') => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(templatePath);
  workbook.calcProperties.fullCalcOnLoad = true;
  const sheet = workbook.worksheets[0];
  sheet.views = sheet.views.map((view) => ({ ...view, style: 'normal' }));
  sheet.getColumn('AC').width = 10;
  addInterviewDecisionColumn(sheet);
  const snapshot = workbook.addWorksheet(snapshotSheetName, { state: 'veryHidden' });
  snapshot.getCell('A1').value = String(drive.id ?? '');
  snapshot.getCell('B1').value = queue;
  const dateSnapshotColumn = panelSnapshotColumn + 2;
  const firstDate = parseQueueDate(cadets[0]?.assessment_date);
  const sharedDate = firstDate && cadets.every((cadet) =>
    queueDate.fields.every(([, key]) => parseQueueDate(cadet[key]) === firstDate),
  ) ? firstDate : null;
  snapshot.getCell(1, dateSnapshotColumn).value = queueDate.snapshotHeading;
  snapshot.getCell(1, dateSnapshotColumn + 1).value = sharedDate;
  const driveDetails = [drive.drive_name, drive.course_type].filter(Boolean);
  sheet.getCell('A1').value = driveDetails.join(' · ');
  const title = drive.course_type === 'Engine'
    ? 'Assistant Engineer - Results of Entrance Examination'
    : 'Results of Entrance Examination';
  sheet.getCell('A3').value = [title, drive.institute_name].filter(Boolean).join(' - Institute ');
  sheet.getCell('A5').value = `For the Year  ${drive.year ?? ''}`;

  const templateRow = sheet.getRow(firstCadetRow);
  for (const column of ['E', 'O', 'S', 'AA', 'AB', 'AC']) {
    const cell = templateRow.getCell(column);
    cell.style = { ...cell.style, protection: { locked: true }, numFmt: column === 'AC' ? '0.00%' : '0.00' };
  }
  const rowStyles = Array.from({ length: lastColumn }, (_, index) =>
    templateRow.getCell(index + 1).style,
  );

  cadets.forEach((cadet, index) => {
    const row = sheet.getRow(firstCadetRow + index);
    if (index > 0) {
      row.height = templateRow.height;
      sheet.mergeCells(`AD${row.number}:AI${row.number}`);
      rowStyles.forEach((style, column) => {
        row.getCell(column + 1).style = style;
      });
    }

    const scores = readInterviewJson(cadet.interview_scores) ?? {};
    const decision = readStoredAssessmentDecision(cadet.mark_for_interview);
    const savedInterviewDecision = readStoredInterviewDecision(cadet.interview_final_decision);
    const values = {
      A: index + 1,
      B: cadet.name_as_in_indos_cert,
      C: String(cadet.cadet_unique_id || cadet.id),
      D: scoreCell(cadet.tenth_avg_percentage),
      E: calculateHscPercentage(cadet),
      F: scoreCell(cadet.twelfth_pcm_avg_percentage),
      P: scoreCell(cadet.essay_writing_mark),
      Q: scoreCell(cadet.english_test),
      R: scoreCell(cadet.ces_test),
      T: cadet.assessment_remarks,
      U: decision === null ? null : assessmentDecision.options[1 - decision],
      V: scoreCell(scores.appearance),
      W: scoreCell(scores.communication),
      X: scoreCell(scores.conduct_manners),
      Y: scoreCell(scores.general_questions),
      Z: scoreCell(cadet.interview_score),
      AD: cadet.interview_remarks,
      AJ: interviewDecision.options.find(({ value }) => value === savedInterviewDecision)?.label,
    };
    for (const [column, value] of Object.entries(values)) {
      sheet.getCell(`${column}${row.number}`).value = value ?? null;
    }
    setDecisionValidation(row.getCell(assessmentDecision.column), assessmentDecision.options, 'Mark for Interview');
    setDecisionValidation(row.getCell(interviewDecision.column), interviewDecision.options.map(({ label }) => label), interviewDecision.label);
    const semesterScores = Array.from({ length: 8 }, (_, index) => {
      const value = cadet[`imu_sem_${index + 1}_percentage`];
      const score = readPercentage(value) ?? scoreCell(value);
      row.getCell(7 + index).value = score;
      return score;
    }).filter((score) => typeof score === 'number');
    const semesters = `G${row.number}:N${row.number}`;
    const semesterAverage = semesterScores.length
      ? sumMarks(semesterScores) / semesterScores.length
      : '';
    row.getCell('O').value = {
      formula: `IF(COUNT(${semesters})=0,"",AVERAGE(${semesters}))`,
      result: semesterAverage,
    };
    const writtenCells = `O${row.number}:R${row.number}`;
    const interviewCells = `V${row.number}:Z${row.number}`;
    const writtenSubtotal = sumMarks([semesterAverage, values.P, values.Q, values.R]);
    const interviewSubtotal = sumMarks([values.V, values.W, values.X, values.Y, values.Z]);
    row.getCell('S').value = { formula: `SUM(${writtenCells})`, result: writtenSubtotal };
    row.getCell('AA').value = { formula: `SUM(${interviewCells})`, result: interviewSubtotal };
    const grandTotal = (interviewSubtotal + writtenSubtotal) / grandTotalMax * 100;
    row.getCell('AB').value = {
      formula: `SUM(AA${row.number},S${row.number})/${grandTotalMax}*100`,
      result: grandTotal,
    };
    row.getCell('AC').value = {
      formula: `+AB${row.number}/${grandTotalMax}`,
      result: grandTotal / grandTotalMax,
    };
    const snapshotRow = snapshot.addRow([row.getCell('C').value, ...fields.map(({ column, kind }) =>
      kind === 'calculated' ? null : row.getCell(column).value,
    )]);
    queueDate.fields.forEach(([, key], offset) => {
      snapshotRow.getCell(dateSnapshotColumn + offset).value = parseQueueDate(cadet[key]);
    });
  });

  const lastRow = Math.max(firstCadetRow, firstCadetRow + cadets.length - 1);
  const panel = getInterviewPanel(cadets);
  snapshot.getCell(1, panelSnapshotColumn).value = panelSnapshotHeading;
  panel.forEach(({ name, designation }, index) => {
    snapshot.getCell(index + 2, panelSnapshotColumn).value = name;
    snapshot.getCell(index + 2, panelSnapshotColumn + 1).value = designation;
  });
  const lastPrintRow = addInterviewerFooter(sheet, lastRow, panel, sharedDate);
  sheet.pageSetup.printArea = `A1:AJ${lastPrintRow}`;
  sheet.pageSetup.fitToHeight = 0;
  return workbook.xlsx.writeBuffer();
};

module.exports = { buildAssessmentQueueWorkbook, getAssessmentQueueFilename };
