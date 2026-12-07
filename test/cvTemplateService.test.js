const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ExcelJS = require('exceljs');
const cvTemplate = require('../src/services/cvTemplateService');
const { withTransaction } = require('../src/utils/withTransaction');
const constants = require('../src/config/constants');
const { ROLES } = constants;

const institute = { id: 'institute-1', institute_upload_type: 'Other' };
const drive = { id: 'drive-1' };
const cv = cvTemplate.getCvTemplateConfig('Other');
const oldCv = cvTemplate.getCvTemplateConfig('Other', '1');
const profileFields = cv.fields.slice(oldCv.fields.length);
const cadet = {
  ...Object.fromEntries(cv.requiredFields.map((key) => [key, '90'])),
  id: 'cadet-1',
  cadet_unique_id: '2026-0001',
  roll_no: 'A-123',
  institute_id: institute.id,
  drive_id: drive.id,
  name_as_in_indos_cert: 'Example Cadet',
  date_of_birth: '2005-05-06',
  email_id: 'cadet@example.com',
  contact_number: '9876543210',
  gender: 'Female',
  address: 'Original address',
  indos_number: '000123',
  eye_vision_left: '6/6',
};

async function openWorkbook(uploadInstitute = institute) {
  const attachment = await cvTemplate.generateCadetCvTemplate({
    cadet,
    institute: uploadInstitute,
    drive,
  });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(attachment.content);
  return workbook;
}

function fieldRow(sheet, field) {
  return sheet.getRow(cv.fields.findIndex(({ key }) => key === field) + 2);
}

async function uploadWorkbook(workbook, { archiveFails = false, photo, instituteId = institute.id } = {}) {
  const controller = { exports: {} };
  const calls = [];
  const archives = [];
  const events = [];
  const photoPaths = [];
  const connection = {
    async beginTransaction() { events.push('begin'); },
    async commit() { events.push('commit'); },
    async rollback() { calls.length = 0; events.push('rollback'); },
    release() { events.push('release'); },
  };
  const dependencies = {
    '../config/constants': constants,
    '../config/database': { async getConnection() { return connection; } },
    '../utils/withTransaction': { withTransaction },
    '../services/schemaCompatibilityService': { async warmCache() {} },
    '../dao/instituteDao': { async getInstituteById() { return institute; } },
    '../dao/cadetDao': {
      async getCadetById(id) { return id === cadet.id ? cadet : null; },
      async getCadetPhoto(id) { return id === cadet.id ? { photo_data: pngPhoto } : null; },
      async updateCadet(id, data, transaction) {
        assert.equal(transaction, workbook ? connection : undefined);
        calls.push({ id, data });
        if (data.photo_path) photoPaths.push(path.join(__dirname, '..', data.photo_path));
      },
    },
    '../dao/cadetCvSubmissionDao': {
      async ensureSupport() {},
      async create(archive, transaction) {
        assert.equal(transaction, connection);
        if (archiveFails) throw new Error('Archive write failed');
        archives.push(archive);
        return 'cv-1';
      },
      async findFile(id, submissionId) {
        const archive = archives.find(({ cadetId }) => cadetId === id);
        if (archive && submissionId === 'cv-1') {
          return { id: 'cv-1', original_name: archive.filename, file_data: archive.buffer };
        }
      },
    },
    '../dao/activityLogDao': { async createLog() {} },
    '../services/cvTemplateService': cvTemplate,
    'node:fs': fs,
    '../services/cadetPhotoService': require('../src/services/cadetPhotoService'),
  };
  const controllerPath = path.join(__dirname, '../src/controllers/cadetController.js');
  vm.runInNewContext(fs.readFileSync(controllerPath, 'utf8'), {
    module: controller,
    Buffer,
    __dirname: path.dirname(controllerPath),
    require: (name) => dependencies[name] || {},
    console: archiveFails ? { error() {} } : console,
  });
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set() { return this; },
    attachment(filename) { this.filename = filename; return this; },
    type() { return this; },
    send(buffer) { this.bytes = buffer; return this; },
  };
  const buffer = workbook && await workbook.xlsx.writeBuffer();
  await controller.exports.uploadCadetCvTemplate({
    params: { id: cadet.id },
    cadet: { ...cadet, photo_path: '/uploads/existing.jpg' },
    user: { id: 'institute-user', role: ROLES.INSTITUTE, instituteId },
    body: { drive_id: drive.id },
    files: {
      ...(buffer ? { file: [{ originalname: 'filled.xlsx', buffer }] } : {}),
      ...(photo ? { photo: [photo] } : {}),
    },
    ip: '127.0.0.1',
  }, res);
  return { res, calls, archives, events, buffer, photoPaths, controller: controller.exports };
}

test('prefills the 29 new fields and uploads edits through the Cadet Profile update handler', async () => {
  const workbook = await openWorkbook();
  const sheet = workbook.getWorksheet('CV Upload');
  assert.equal(workbook.getWorksheet('Cadet Photo'), undefined);
  assert.equal(sheet.getCell('E3').value, null);
  assert.equal(profileFields.length, 29);
  assert.equal(cv.fields.some(({ key }) => key === 'graduation_university'), false);
  assert.equal(fieldRow(sheet, 'address').getCell(2).value, 'Original address');
  assert.equal(fieldRow(sheet, 'indos_number').getCell(2).value, '000123');
  assert.equal(fieldRow(sheet, 'eye_vision_left').getCell(2).value, '6/6');
  assert.equal(fieldRow(sheet, 'eye_vision_left').getCell(2).numFmt, '@');
  assert.equal(fieldRow(sheet, 'nationality').getCell(2).value ?? '', '');

  const expected = {};
  for (const field of profileFields) {
    const row = fieldRow(sheet, field.key);
    assert.equal(row.getCell(1).value, field.label);
    assert.equal(row.getCell(2).protection.locked, false);
    const value = field.options?.[0] ?? `Updated ${field.label}`;
    row.getCell(2).value = value;
    expected[field.key] = value;
  }
  fieldRow(sheet, 'passport_number').getCell(2).value = '000987';
  expected.passport_number = '000987';

  const { res, calls } = await uploadWorkbook(workbook);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, cadet.id);
  assert.equal(calls[0].data.passing_out_date, null);
  assert.equal(Object.hasOwn(calls[0].data, 'photo_path'), false);
  assert.deepEqual(
    Object.fromEntries(profileFields.map(({ key }) => [key, calls[0].data[key]])),
    expected,
  );
});

test('honors cleared values and leaves untouched profile values out of the update', async () => {
  const workbook = await openWorkbook();
  const sheet = workbook.getWorksheet('CV Upload');
  fieldRow(sheet, 'address').getCell(2).value = null;
  fieldRow(sheet, 'stcw_security_training').getCell(2).value = 'done';
  const buffer = await workbook.xlsx.writeBuffer();
  const currentCadet = { ...cadet, indos_number: '001234', nationality: 'Indian' };
  const result = await cvTemplate.parseCadetCvTemplate(buffer, {
    cadet: currentCadet, institute, driveId: drive.id,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.data.address, null);
  assert.equal(result.data.stcw_security_training, 'Done');
  assert.equal(Object.hasOwn(result.data, 'indos_number'), false);
  assert.equal(Object.hasOwn(result.data, 'nationality'), false);

  fieldRow(sheet, 'stcw_security_training').getCell(2).value = 'invalid';
  const invalid = await cvTemplate.parseCadetCvTemplate(await workbook.xlsx.writeBuffer(), {
    cadet, institute, driveId: drive.id,
  });
  assert.match(invalid.errors[0], /Security Training for Sea Farers.*Done, Not Done/);
});

test('accepts previously emailed standard CVs and keeps Panama on its existing template', async () => {
  const legacy = await openWorkbook();
  const sheet = legacy.getWorksheet('CV Upload');
  const metadata = legacy.getWorksheet('_metadata');
  sheet.spliceRows(oldCv.fields.length + 2, profileFields.length);
  metadata.getCell('B1').value = '1';
  metadata.spliceRows(9, profileFields.length);
  const result = await cvTemplate.parseCadetCvTemplate(await legacy.xlsx.writeBuffer(), {
    cadet, institute, driveId: drive.id,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.data.name_as_in_indos_cert, cadet.name_as_in_indos_cert);
  assert.equal(Object.hasOwn(result.data, 'address'), false);

  const panamaInstitute = { ...institute, institute_upload_type: 'Panama' };
  const panama = await openWorkbook(panamaInstitute);
  assert.equal(panama.getWorksheet('_metadata').getCell('B1').value, '1');
  const panamaResult = await cvTemplate.parseCadetCvTemplate(await panama.xlsx.writeBuffer(), {
    cadet, institute: panamaInstitute, driveId: drive.id,
  });
  assert.deepEqual(panamaResult.errors, []);
  assert.equal(Object.hasOwn(panamaResult.data, 'address'), false);
});

const pngPhoto = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFAQMAAAC6v8ThAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NggAEAAAoAAef42voAAAAASUVORK5CYII=',
  'base64',
);
const photoUpload = { originalname: 'portrait.png', buffer: pngPhoto };

test('imports profile edits from an older CV without changing the existing photo', async () => {
  const workbook = await openWorkbook();
  const details = workbook.getWorksheet('CV Upload');
  fieldRow(details, 'address').getCell(2).value = 'New address';
  const picture = workbook.addImage({ buffer: pngPhoto, extension: 'png' });
  workbook.addWorksheet('Cadet Photo').addImage(picture, 'B5:D15');

  const { res, calls } = await uploadWorkbook(workbook);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].data.address, 'New address');
  for (const field of ['photo_path', 'photo_data', 'photo_mime_type', 'photo_name']) {
    assert.equal(Object.hasOwn(calls[0].data, field), false);
  }
});

test('saves a separate photo to Cadet Profile with the CV submission', async (t) => {
  const { res, calls, archives, photoPaths } = await uploadWorkbook(await openWorkbook(), { photo: photoUpload });
  t.after(() => Promise.all(photoPaths.map((filename) => fs.promises.rm(filename, { force: true }))));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.cv_submission_id, 'cv-1');
  assert.equal(archives.length, 1);
  assert.match(calls[0].data.photo_path, /^\/uploads\/[a-f0-9-]+\.jpg$/);
  assert.equal(calls[0].data.photo_name, 'portrait.png');
  assert.equal(calls[0].data.photo_mime_type, 'image/jpeg');
  assert.equal(calls[0].data.photo_data, null);
  assert.deepEqual((await fs.promises.readFile(photoPaths[0])).subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
});

test('saves a photo by itself without editing CV data or archiving a submission', async (t) => {
  const { res, calls, archives, events, photoPaths } = await uploadWorkbook(null, { photo: photoUpload });
  t.after(() => Promise.all(photoPaths.map((filename) => fs.promises.rm(filename, { force: true }))));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message, 'Profile photo saved.');
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].data).sort(), ['photo_data', 'photo_mime_type', 'photo_name', 'photo_path']);
  assert.equal(calls[0].data.photo_name, 'portrait.png');
  assert.match(calls[0].data.photo_path, /^\/uploads\/[a-f0-9-]+\.jpg$/);
  assert.equal(archives.length, 0);
  assert.deepEqual(events, []);
});

test('rejects a submission with no files and a photo sent by another institute', async () => {
  const empty = await uploadWorkbook(null);
  assert.equal(empty.res.statusCode, 400);
  assert.equal(empty.calls.length, 0);
  const forbidden = await uploadWorkbook(null, { photo: photoUpload, instituteId: 'another-institute' });
  assert.equal(forbidden.res.statusCode, 403);
  assert.equal(forbidden.calls.length, 0);
  assert.equal(forbidden.photoPaths.length, 0);
});

test('rejects a non-image or oversized photo before saving the CV or touching the profile', async () => {
  const workbook = await openWorkbook();
  for (const [buffer, status] of [[Buffer.from('Not a picture'), 400], [Buffer.alloc(constants.MAX_FILE_SIZE.CADET_PHOTO + 1), 413]]) {
    const { res, calls, archives, photoPaths } = await uploadWorkbook(workbook, { photo: { ...photoUpload, buffer } });
    assert.equal(res.statusCode, status);
    assert.equal(calls.length, 0);
    assert.equal(archives.length, 0);
    assert.equal(photoPaths.length, 0);
  }
});

test('archives the exact uploaded workbook, previews submitted fields and scopes the file to the cadet', async () => {
  const workbook = await openWorkbook();
  fieldRow(workbook.getWorksheet('CV Upload'), 'address').getCell(2).value = 'Submitted address';
  const { res, archives, buffer, events, controller } = await uploadWorkbook(workbook);
  assert.equal(res.body.cv_submission_id, 'cv-1');
  assert.deepEqual(events, ['begin', 'commit', 'release']);
  assert.deepEqual(archives[0].buffer, buffer);

  const req = { params: { id: cadet.id, submissionId: 'cv-1' } };
  await controller.previewCadetCvSubmission(req, res);
  const address = res.body.data.sections.find(({ title }) => title === 'Address Details');
  assert.equal(address.fields.find(({ label }) => label === 'Current Address').value, 'Submitted address');
  await controller.downloadCadetCvSubmission(req, res);
  assert.equal(res.filename, 'filled.xlsx');
  assert.deepEqual(res.bytes, buffer);
  await controller.downloadCadetCvSubmission({ params: { ...req.params, id: 'different-cadet' } }, res);
  assert.equal(res.statusCode, 404);
});

test('provides the current profile fields and photo for the CV PDF', async () => {
  const { res, controller } = await uploadWorkbook(null);
  res.statusCode = 200;
  await controller.getCurrentCadetCv({ params: { id: cadet.id } }, res);
  assert.equal(res.statusCode, 200);
  const profile = res.body.data;
  assert.equal(profile.cadetId, cadet.cadet_unique_id);
  assert.match(profile.photo, /^data:image\/jpeg;base64,/);
  const fields = profile.sections.flatMap(({ fields }) => fields);
  assert.ok(!fields.some(({ label }) => label === 'Roll No'));
  assert.equal(fields.find(({ label }) => label === 'Current Address').value, cadet.address);
  assert.equal(fields.find(({ label }) => label === 'INDoS Number').value, cadet.indos_number);
});

test('rolls back the profile and cleans up the new photo when the original CV cannot be archived', async () => {
  const workbook = await openWorkbook();
  const { res, events, calls, archives, photoPaths } = await uploadWorkbook(workbook, { archiveFails: true, photo: photoUpload });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(events, ['begin', 'rollback', 'release']);
  assert.equal(calls.length, 0);
  assert.equal(archives.length, 0);
  assert.equal(photoPaths.length, 1);
  await assert.rejects(fs.promises.access(photoPaths[0]), { code: 'ENOENT' });
});
