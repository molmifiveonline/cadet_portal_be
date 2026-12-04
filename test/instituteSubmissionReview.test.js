const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const xlsx = require('xlsx');
const constants = require('../src/config/constants');
const { withTransaction } = require('../src/utils/withTransaction');
const excel = require('../src/services/excelImportService');
const validation = require('../src/utils/validationUtils');

const drive = { id: 'drive-1', drive_name: 'Example Deck', institute_id: 'institute-1', year: 2026, course_type: 'Deck' };
const makeWorkbook = (rows) => {
  const sheet = {};
  xlsx.utils.sheet_add_aoa(sheet, [
    ['Name as in INDOS', 'Gender', 'Contact Number', 'Email ID', 'Course'],
    ...rows,
  ], { origin: 'A3' });
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, sheet, 'Cadets');
  return xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};

const loadController = (name, sources) => {
  const file = path.join(__dirname, '../src/controllers', name);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    process: { env: {} },
    console: { error() {} },
    require: (dependency) => sources[dependency] || {},
  }, { filename: file });
  return module.exports;
};

const setup = (rows, { rejectSecond = false } = {}) => {
  const file = makeWorkbook(rows);
  const submission = { ...drive, id: 'sub-1', drive_id: drive.id, batch_year: drive.year, original_name: 'Institute.xlsx', status: 'pending' };
  const history = [];
  const created = [];
  const connection = {
    async beginTransaction() { history.push('begin'); },
    async query(sql) {
      if (sql.startsWith('SELECT status FROM institute_submissions')) return [[{ status: submission.status }]];
      if (sql.startsWith('SELECT status FROM recruitment_drives')) return [[{ status: 'Received' }]];
      if (sql.startsWith('UPDATE recruitment_drives')) {
        history.push('drive-updated');
        return [{}];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    async commit() { history.push('commit'); },
    async rollback() { history.push('rollback'); created.length = 0; },
    release() { history.push('release'); },
  };
  const instituteDao = {
    async getSubmissionById(id) { return id === submission.id ? submission : undefined; },
    async getSubmissionFile(id) { return id === submission.id ? { original_name: submission.original_name, file_data: file } : undefined; },
    async getInstituteById() { return { institute_upload_type: 'Other' }; },
    async getAllSubmissions(_limit, _offset, status, _search, instituteId, year, course, driveId, submissionId, strict) {
      assert.deepEqual([instituteId, year, course, driveId, strict], [drive.institute_id, drive.year, drive.course_type, drive.id, true]);
      const match = (status === 'all' || status === submission.status) && (!submissionId || submissionId === submission.id);
      return { data: match ? [submission] : [] };
    },
    async getSubmissionImportSummary() { return { imported_count: created.length, imported_at: '2026-12-01T12:00:00Z' }; },
    async updateSubmissionStatus(id, status, transaction, count) {
      assert.equal(id, submission.id);
      assert.equal(transaction, connection);
      assert.equal(count, created.length);
      submission.status = status;
    },
  };
  const common = {
    '../config/constants': constants,
    '../dao/instituteDao': instituteDao,
    '../dao/recruitmentDriveDao': { async getRecruitmentDriveById() { return drive; } },
  };
  const importController = loadController('instituteSubmissionController.js', {
    ...common,
    '../config/database': { async getConnection() { return connection; } },
    '../utils/withTransaction': { withTransaction },
    '../services/schemaCompatibilityService': { async warmCache() {} },
    '../services/excelImportService': excel,
    '../utils/validationUtils': validation,
    '../dao/cadetDao': {
      async createCadet(cadet, transaction) {
        assert.equal(transaction, connection);
        assert.equal(cadet.drive_id, drive.id);
        if (rejectSecond && created.length) throw Object.assign(new Error('Duplicate key'), { code: 'ER_DUP_ENTRY' });
        created.push(cadet);
        return 'cadet-1';
      },
    },
  });
  const controller = loadController('recruitmentDriveController.js', {
    ...common,
    './instituteSubmissionController': importController,
  });
  return { controller, history, created, file };
};

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  set() { return this; },
  json(body) { this.body = body; return this; },
  attachment(filename) { this.filename = filename; return this; },
  send(buffer) { this.buffer = buffer; return this; },
});

const req = { params: { id: drive.id }, query: { submission_id: 'sub-1' }, body: { submission_id: 'sub-1' }, ip: '127.0.0.1' };
const validCadet = ['Example Cadet', 'Female', '9876543210', 'cadet@example.com', 'Deck'];

test('previews and imports the selected submission once and downloads its original Excel after import', async () => {
  const { controller, history, created, file } = setup([validCadet]);
  const preview = response();
  await controller.previewSubmitCadets(req, preview);
  assert.equal(preview.body.cadets[0].rowNumber, 4);
  assert.equal(preview.body.submission_id, 'sub-1');
  const wrongFile = response();
  await controller.submitCadetDetails({ ...req, body: { submission_id: 'unrelated' } }, wrongFile);
  assert.equal(wrongFile.statusCode, 409);
  await controller.submitCadetDetails(req, response());
  assert.equal(created.length, 1);
  assert.deepEqual(history, ['begin', 'drive-updated', 'commit', 'release']);
  const duplicate = response();
  await controller.submitCadetDetails(req, duplicate);
  assert.equal(duplicate.statusCode, 409);
  const download = response();
  await controller.downloadDriveInstituteSubmission({ params: { id: drive.id, submissionId: 'sub-1' } }, download);
  assert.equal(download.filename, 'Institute.xlsx');
  assert.deepEqual(download.buffer, file);
  const summary = response();
  await controller.getDriveInstituteSubmission(req, summary);
  assert.equal(summary.body.data.imported_count, 1);
});

test('reports actual Excel row validation errors and rolls back a failed import', async () => {
  const invalid = setup([validCadet, ['', 'Incorrect', '123', 'bad-email', 'Deck']]);
  const preview = response();
  await invalid.controller.previewSubmitCadets(req, preview);
  assert.ok(preview.body.errors.length >= 3);
  assert.ok(preview.body.errors.every(({ sheet, row }) => sheet === 'Cadets' && row === 5));
  const blocked = response();
  await invalid.controller.submitCadetDetails(req, blocked);
  assert.equal(blocked.statusCode, 400);
  assert.deepEqual(invalid.history, []);

  const failed = setup([validCadet, validCadet], { rejectSecond: true });
  const result = response();
  await failed.controller.submitCadetDetails(req, result);
  assert.equal(result.statusCode, 422);
  assert.equal(result.body.errors[0].row, 5);
  assert.equal(failed.created.length, 0);
  assert.deepEqual(failed.history, ['begin', 'rollback', 'release']);
});
