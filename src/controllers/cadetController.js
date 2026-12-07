const fs = require('node:fs');
const cadetDao = require('../dao/cadetDao');
const cadetCvSubmissionDao = require('../dao/cadetCvSubmissionDao');
const db = require('../config/database');
const { withTransaction } = require('../utils/withTransaction');
const { warmCache } = require('../services/schemaCompatibilityService');
const instituteDao = require('../dao/instituteDao');
const assessmentDao = require('../dao/assessmentDao');
const activityLogDao = require('../dao/activityLogDao');
const shortlistService = require('../services/shortlistService');
const recruitmentDriveDao = require('../dao/recruitmentDriveDao');
const {
  DEFAULT_PAGE_SIZE,
  ROLES,
  EXCEL_HEADER_KEYWORDS,
  SUBMISSION_STATUS,
} = require('../config/constants');
const { DISPLAY_STATUS, WORKFLOW_PHASES } = require('../services/recruitmentWorkflowService');
const { normalizeCadetDatabaseValues } = require('../utils/cadetDataUtils');
const {
  parseExcelFile,
  findHeaderRow,
  mapRowToCadetData,
  isRowEmpty,
  validateExcelPhoneFields,
  validateExcelGenderFields,
} = require('../services/excelImportService');
const { parseCadetCvTemplate, previewCadetCvTemplate, getCurrentCadetCvSections } = require('../services/cvTemplateService');
const { CadetPhotoError, normalizeCadetPhoto, validateCadetPhotoSize, withCadetPhoto, readCadetUploadPhoto, renderCadetPhoto } = require('../services/cadetPhotoService');
const {
  getEmailValidationMessage,
  getPhoneValidationMessage,
  sanitizePhoneValue,
} = require('../utils/validationUtils');

const sanitizeAndValidateCadetPhone = (cadetData) => {
  if (!cadetData || cadetData.contact_number === undefined) return '';

  cadetData.contact_number = sanitizePhoneValue(cadetData.contact_number);
  return getPhoneValidationMessage(cadetData.contact_number, 'Phone');
};

const validateCadetEmail = (cadetData) => {
  if (!cadetData || cadetData.email_id === undefined) return '';
  return getEmailValidationMessage(cadetData.email_id);
};

const getAllCadets = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || DEFAULT_PAGE_SIZE;
    const search = req.query.search || '';
    // If the logged-in user is an Institute, force their ID instead of trusting the query param
    const instituteId =
      req.user?.role === ROLES.INSTITUTE
        ? req.user.instituteId
        : req.query.instituteId;
    const batch = req.query.batch;
    const batch_year = req.query.batch_year;
    const course_type = req.query.course_type;
    const drive_id = req.query.drive_id;
    const status = req.query.status;

    const offset = (page - 1) * limit;

    const filters = {
      search,
      instituteId,
      batch,
      batch_year,
      course_type,
      drive_id,
      status,
    };

    const { data, total } = await cadetDao.getAllCadets(limit, offset, filters);

    res.json({
      data,
      total,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Get All Cadets Error:', error);
    res
      .status(500)
      .json({ message: 'Error fetching cadets', error: error.message });
  }
};

const importCadets = async (req, res) => {
  try {
    const file = req.file;
    const { instituteId, batchName } = req.body;

    if (!file) {
      return res.status(400).json({ message: 'Excel file is required' });
    }

    if (!instituteId) {
      return res.status(400).json({ message: 'Institute ID is required' });
    }

    const fs = require('fs');
    const fileBuffer = file.buffer || fs.readFileSync(file.path);
    const { rawData } = parseExcelFile(fileBuffer);

    const headerKeywords = EXCEL_HEADER_KEYWORDS;
    const headerInfo = findHeaderRow(rawData, headerKeywords);
    if (!headerInfo) {
      return res
        .status(400)
        .json({ message: 'Could not identify header row in Excel file' });
    }

    const { rowIndex: headerRowIndex, headers } = headerInfo;
    const phoneValidationMessage = validateExcelPhoneFields(
      rawData,
      headers,
      headerRowIndex + 1,
    );
    if (phoneValidationMessage) {
      return res.status(400).json({ message: phoneValidationMessage });
    }

    const genderValidationMessage = validateExcelGenderFields(
      rawData,
      headers,
      headerRowIndex + 1,
    );
    if (genderValidationMessage) {
      return res.status(400).json({ message: genderValidationMessage });
    }

    let importedCount = 0;
    let failedCount = 0;

    const timestamp = Date.now();
    const filename = `${instituteId}_${timestamp}_${file.originalname}`;

    const submissionId = await instituteDao.createSubmission(
      instituteId,
      filename,
      file.originalname,
      fileBuffer,
    );

    await instituteDao.updateSubmissionStatus(
      submissionId,
      SUBMISSION_STATUS.IMPORTED,
    );

    const mockSubmission = {
      institute_id: instituteId,
      id: submissionId,
    };

    for (let i = headerRowIndex + 1; i < rawData.length; i++) {
      const rowData = rawData[i];
      if (isRowEmpty(rowData)) continue;

      try {
        const cadetData = mapRowToCadetData(rowData, headers, mockSubmission);
        if (batchName) cadetData.batch = batchName;

        const phoneValidationMessage = sanitizeAndValidateCadetPhone(cadetData);
        if (phoneValidationMessage) {
          return res.status(400).json({ message: phoneValidationMessage });
        }

        if (cadetData.name_as_in_indos_cert) {
          await cadetDao.createCadet(cadetData);
          importedCount++;
        } else {
          failedCount++;
        }
      } catch (err) {
        console.error('Error importing row:', i, err);
        failedCount++;
      }
    }

    if (req.user && req.user.id) {
      await activityLogDao.createLog(
        req.user.id,
        'IMPORT_CADETS',
        `Imported ${importedCount} cadets for institute ${instituteId}`,
        req.ip || req.connection.remoteAddress,
      );
    }

    res.json({
      success: true,
      message: 'Import completed',
      imported: importedCount,
      failed: failedCount,
    });
  } catch (error) {
    console.error('Import Cadets Error:', error);
    res
      .status(500)
      .json({ message: 'Error importing cadets', error: error.message });
  }
};

const getCadetById = async (req, res) => {
  try {
    const { id } = req.params;
    const cadet = await cadetDao.getCadetById(id);
    
    if (!cadet) {
      return res.status(404).json({ message: 'Cadet not found' });
    }

    // Dynamic shortlisting check
    cadet.is_shortlisted = shortlistService.checkShortlistCriteria(cadet);

    if (req.user && req.user.role === ROLES.INSTITUTE && req.user.instituteId) {
      if (cadet.institute_id !== req.user.instituteId) {
        return res
          .status(403)
          .json({ message: 'Unauthorized access to this cadet data' });
      }
    }

    res.json({ data: cadet });
  } catch (error) {
    console.error('Get Cadet By ID Error:', error);
    res
      .status(500)
      .json({ message: 'Error fetching cadet details', error: error.message });
  }
};

const getShortlistedCadets = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || DEFAULT_PAGE_SIZE;
    const search = req.query.search || '';
    const instituteId =
      req.user?.role === ROLES.INSTITUTE
        ? req.user.instituteId
        : req.query.instituteId;

    const batch_year = req.query.batch_year;
    const course_type = req.query.course_type;
    const drive_id = req.query.drive_id;
    const offset = (page - 1) * limit;

    const filters = {
      search,
      instituteId,
      batch_year,
      course_type,
      drive_id,
    };

    const { data, total } = await shortlistService.getShortlistedCadets(
      limit,
      offset,
      filters,
    );

    res.json({
      data,
      total,
      page,
      limit,
      last_page: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Get Shortlisted Cadets Error:', error);
    res.status(500).json({
      message: 'Error fetching shortlisted cadets',
      error: error.message,
    });
  }
};

const getShortlistStats = async (req, res) => {
  try {
    const stats = await shortlistService.getShortlistStats();
    res.json(stats);
  } catch (error) {
    console.error('Get Shortlist Stats Error:', error);
    res.status(500).json({
      message: 'Error fetching shortlist statistics',
      error: error.message,
    });
  }
};

const getInstituteShortlistedCadets = async (req, res) => {
  try {
    const instituteId = req.user?.instituteId;

    if (!instituteId) {
      return res.status(403).json({
        message: 'Access denied. Institute ID not found in token.',
      });
    }

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || DEFAULT_PAGE_SIZE;
    const search = req.query.search || '';
    const drive_id = req.query.drive_id || req.query.driveId;
    const offset = (page - 1) * limit;

    const filters = {
      search,
      instituteId,
      drive_id,
    };

    const { data, total } = await shortlistService.getShortlistedCadets(
      limit,
      offset,
      filters,
    );

    // Also fetch cadets with pending academic data requests
    const academicCadets = await cadetDao.getInstituteAcademicRequestCadets(instituteId, search, drive_id);

    // Merge and de-duplicate by cadet ID
    const existingIds = new Set(data.map(c => c.id));
    const merged = [...data];
    for (const cadet of academicCadets) {
      if (!existingIds.has(cadet.id)) {
        merged.push(cadet);
        existingIds.add(cadet.id);
      }
    }

    // Extract unique drive IDs
    const driveIds = [...new Set(merged.map(c => c.drive_id).filter(Boolean))];
    const driveMedicalStatusMap = await cadetDao.checkDrivesHaveMedical(driveIds);

    // Apply override logic
    for (const cadet of merged) {
      if (cadet.has_pending_academic_request) {
        cadet.can_edit_pending_details = true;
      } else if (cadet.drive_id && driveMedicalStatusMap[cadet.drive_id]) {
        cadet.can_edit_pending_details = false;
      }
    }

    // Adjust total count. Note: getShortlistedCadets is paginated, so total is the total in DB.
    // We add the number of academic cadets that were not already in the main set.
    // For a highly accurate total, we count academic cadets that are not in the main set overall.
    // But since academicCadets is fetched without pagination limit (up to 200), we can compute:
    const extraCount = academicCadets.filter(c => !data.some(d => d.id === c.id)).length;
    const finalTotal = total + extraCount;

    res.json({
      data: merged,
      total: finalTotal,
      page,
      limit,
      last_page: Math.ceil(finalTotal / limit),
    });

  } catch (error) {
    console.error('Get Institute Shortlisted Cadets Error:', error);
    res.status(500).json({
      message: 'Error fetching shortlisted cadets',
      error: error.message,
    });
  }
};

const getInstitutePendingRequestSummary = async (req, res) => {
  try {
    const instituteId = req.user?.instituteId;

    if (!instituteId) {
      return res.status(403).json({
        message: 'Access denied. Institute ID not found in token.',
      });
    }

    const summary = await cadetDao.getInstitutePendingSummary(instituteId);
    res.json({ data: summary });
  } catch (error) {
    console.error('Get Institute Pending Request Summary Error:', error);
    res.status(500).json({
      message: 'Error fetching pending request summary',
      error: error.message,
    });
  }
};


const createCadet = async (req, res) => {
  try {
    let cadetData = req.body;
    try {
      cadetData = normalizeCadetDatabaseValues(cadetData);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    cadetData.status = cadetData.status || DISPLAY_STATUS.UPLOADED;
    cadetData.workflow_phase = cadetData.workflow_phase || WORKFLOW_PHASES.UPLOADED;
    cadetData.workflow_result = cadetData.workflow_result || 'pending';
    delete cadetData.photo;
    delete cadetData.photo_data;
    delete cadetData.photo_mime_type;
    delete cadetData.photo_name;
    delete cadetData.photo_path;
    delete cadetData.created_at;
    delete cadetData.is_shortlisted;
    delete cadetData.declaration_accepted;

    const phoneValidationMessage = sanitizeAndValidateCadetPhone(cadetData);
    if (phoneValidationMessage) {
      return res.status(400).json({ message: phoneValidationMessage });
    }

    if (!cadetData.gender || String(cadetData.gender).trim() === '') {
      return res.status(400).json({ message: 'Gender is a mandatory field' });
    }
    const genderVal = String(cadetData.gender).trim().toLowerCase();
    if (genderVal !== 'male' && genderVal !== 'female') {
      return res.status(400).json({ message: 'Gender must be either Male or Female' });
    }

    const emailValidationMessage = validateCadetEmail(cadetData);
    if (emailValidationMessage) {
      return res.status(400).json({ message: emailValidationMessage });
    }

    if (cadetData.institute_id && cadetData.batch_year && cadetData.course) {
      const drive = await recruitmentDriveDao.getDriveByContext(cadetData.institute_id, cadetData.batch_year, cadetData.course);
      if (drive) {
        cadetData.drive_id = drive.id;
      }
    }

    const newCadetId = await withCadetPhoto(req.file, (photo) =>
      cadetDao.createCadet({ ...cadetData, ...photo }),
    );

    if (req.user && req.user.id) {
      await activityLogDao.createLog(
        req.user.id,
        'CREATE_CADET',
        `Created new cadet: ${cadetData.name_as_in_indos_cert || 'Unknown'}`,
        req.ip || req.connection.remoteAddress,
      );
    }

    res.status(201).json({
      message: 'Cadet created successfully',
      data: { id: newCadetId },
    });
  } catch (error) {
    if (error instanceof CadetPhotoError) return res.status(error.statusCode).json({ message: error.message });
    console.error('Create Cadet Error:', error);

    res
      .status(500)
      .json({ message: 'Error creating cadet', error: error.message });
  }
};

const updateCadet = async (req, res) => {
  try {
    const { id } = req.params;
    let cadetData = { ...req.body };
    try {
      cadetData = normalizeCadetDatabaseValues(cadetData);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }

    // Prevent overwriting sensitive or managed fields
    delete cadetData.id;
    delete cadetData.photo;
    delete cadetData.photo_data;
    delete cadetData.photo_mime_type;
    delete cadetData.photo_name;
    delete cadetData.photo_path;
    delete cadetData.created_at;
    delete cadetData.is_shortlisted;
    delete cadetData.declaration_accepted;

    const existingCadet = await cadetDao.getCadetById(id);
    if (!existingCadet) {
      return res.status(404).json({ message: 'Cadet not found' });
    }

    if (req.user && req.user.role === ROLES.INSTITUTE && req.user.instituteId) {
      if (existingCadet.institute_id !== req.user.instituteId) {
        return res
          .status(403)
          .json({ message: 'Unauthorized access to this cadet data' });
      }
    }

    delete cadetData.institute_name;

    // For institute users, only allow editing personal/academic fields
    if (req.user && req.user.role === ROLES.INSTITUTE) {
      const protectedFields = [
        'status',
        'workflow_phase',
        'workflow_result',
        'drive_id',
        'shortlisted_at',
        'assessment_invitation_sent_at',
        'assessment_score',
        'assessment_result',
        'interview_score',
        'interview_result',
        'medical_result',
        'medical_date',
        'final_selection_status',
      ];
      protectedFields.forEach((field) => delete cadetData[field]);
    }

    const phoneValidationMessage = sanitizeAndValidateCadetPhone(cadetData);
    if (phoneValidationMessage) {
      return res.status(400).json({ message: phoneValidationMessage });
    }

    if (cadetData.gender !== undefined) {
      if (!cadetData.gender || String(cadetData.gender).trim() === '') {
        return res.status(400).json({ message: 'Gender is a mandatory field' });
      }
      const genderVal = String(cadetData.gender).trim().toLowerCase();
      if (genderVal !== 'male' && genderVal !== 'female') {
        return res.status(400).json({ message: 'Gender must be either Male or Female' });
      }
    }

    const emailValidationMessage = validateCadetEmail(cadetData);
    if (emailValidationMessage) {
      return res.status(400).json({ message: emailValidationMessage });
    }

    // Check if mandatory fields are filled
    const mandatoryFields = [
      'name_as_in_indos_cert',
      'email_id',
      'contact_number',
      'date_of_birth',
      'gender',
      'tenth_avg_percentage',
      'tenth_std_maths',
      'tenth_std_science',
      'tenth_std_english',
      'twelfth_pcm_avg_percentage',
      'twelfth_std_english',
      'imu_rank',
    ];

    const updatedCadet = { ...existingCadet, ...cadetData };
    const allFilled = mandatoryFields.every(
      (field) => updatedCadet[field] !== null && updatedCadet[field] !== '',
    );

    if (allFilled) {
      cadetData.institute_detail_filled = 1;
    } else {
      cadetData.institute_detail_filled = 0;
    }

    await withCadetPhoto(req.file, (photo) => cadetDao.updateCadet(id, { ...cadetData, ...photo }));

    if (req.user && req.user.id) {
      await activityLogDao.createLog(
        req.user.id,
        'UPDATE_CADET',
        `Updated cadet ${existingCadet.name_as_in_indos_cert}`,
        req.ip || req.connection.remoteAddress,
      );
    }

    res.json({ message: 'Cadet updated successfully' });
  } catch (error) {
    if (error instanceof CadetPhotoError) return res.status(error.statusCode).json({ message: error.message });
    console.error('Update Cadet Error:', error);

    res
      .status(500)
      .json({ message: 'Error updating cadet', error: error.message });
  }
};

const previewCadetPhoto = async (req, res) => {
  const image = await normalizeCadetPhoto(req.file);
  return res.set('Cache-Control', 'private, no-store').type('jpeg').send(image);
};

const uploadCadetCvTemplate = async (req, res) => {
  const file = req.files?.file?.[0];
  const photo = req.files?.photo?.[0];
  try {
    const { id } = req.params;
    if (!file && !photo) {
      return res.status(400).json({ message: 'Choose an Excel CV, a profile photo, or both.' });
    }

    const isExcelFile =
      file?.originalname?.toLowerCase().endsWith('.xlsx') ||
      file?.mimetype ===
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    if (file && !isExcelFile) {
      return res.status(400).json({
        message: 'Please upload the completed .xlsx pending details template.',
      });
    }

    const existingCadet = req.cadet || await cadetDao.getCadetById(id);
    if (!existingCadet) {
      return res.status(404).json({ message: 'Cadet not found' });
    }

    if (req.user && req.user.role === ROLES.INSTITUTE && req.user.instituteId) {
      if (existingCadet.institute_id !== req.user.instituteId) {
        return res
          .status(403)
          .json({ message: 'Unauthorized access to this cadet data' });
      }
    }

    const requestedDriveId = req.body?.drive_id || req.body?.driveId;
    const driveId = existingCadet.drive_id || requestedDriveId;
    if (existingCadet.drive_id && requestedDriveId && requestedDriveId !== existingCadet.drive_id) {
      return res.status(400).json({ message: 'The selected cadet belongs to a different recruitment drive.' });
    }

    if (!file) {
      await withCadetPhoto(photo, (profilePhoto) => cadetDao.updateCadet(id, profilePhoto));
      if (req.user?.id) {
        await activityLogDao.createLog(
          req.user.id,
          'UPDATE_CADET_PHOTO',
          `Updated the profile photo for cadet ${existingCadet.name_as_in_indos_cert || existingCadet.cadet_unique_id || id}`,
          req.ip || req.connection.remoteAddress,
        );
      }
      return res.json({ success: true, message: 'Profile photo saved.' });
    }

    if (photo) validateCadetPhotoSize(photo);
    const institute = await instituteDao.getInstituteById(existingCadet.institute_id);
    const fileBuffer = file.buffer;
    const { errors, data, assessmentData, requiredFields } = await parseCadetCvTemplate(fileBuffer, {
      cadet: existingCadet,
      driveId,
      institute,
    });

    if (errors.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Pending details template validation failed',
        errors,
      });
    }

    const updatedCadet = { ...existingCadet, ...data };

    const allFilled = requiredFields.every(
      (field) => updatedCadet[field] !== null && updatedCadet[field] !== '',
    );

    await Promise.all([cadetCvSubmissionDao.ensureSupport(), warmCache()]);
    const cvSubmissionId = await withCadetPhoto(photo, (profilePhoto) => withTransaction(db, async (connection) => {
      await cadetDao.updateCadet(id, {
        ...data,
        ...profilePhoto,
        institute_detail_filled: allFilled ? 1 : 0,
      }, connection);

      if (assessmentData?.ces_test || assessmentData?.english_test || assessmentData?.remarks) {
        await assessmentDao.createOrUpdateAssessment({
          cadet_id: id,
          ...assessmentData,
        }, connection);
      }

      return cadetCvSubmissionDao.create({
        cadetId: id,
        driveId,
        uploadedBy: req.user?.id,
        filename: file.originalname || 'Submitted CV.xlsx',
        buffer: fileBuffer,
      }, connection);
    }));

    if (req.user && req.user.id) {
      await activityLogDao.createLog(
        req.user.id,
        'UPLOAD_CADET_CV_TEMPLATE',
        `Uploaded completed pending details template for cadet ${existingCadet.name_as_in_indos_cert || existingCadet.cadet_unique_id || id}`,
        req.ip || req.connection.remoteAddress,
      );
    }

    res.json({
      success: true,
      message: photo ? 'CV and profile photo saved.' : 'Cadet pending details updated successfully',
      institute_detail_filled: allFilled ? 1 : 0,
      cv_submission_id: cvSubmissionId,
    });
  } catch (error) {
    if (error instanceof CadetPhotoError) return res.status(error.statusCode).json({ message: error.message });
    console.error('Upload Cadet CV Template Error:', error);
    res.status(500).json({
      success: false,
      message: file ? 'Error processing cadet pending details template' : 'Could not save the cadet profile photo.',
      error: error.message,
    });
  }
};

const listCadetCvSubmissions = async (req, res) => {
  const submissions = await cadetCvSubmissionDao.listByCadet(req.params.id);
  res.set('Cache-Control', 'private, no-store').json({ data: submissions });
};

const getCurrentCadetCv = async (req, res) => {
  const cadet = await cadetDao.getCadetById(req.params.id);
  if (!cadet) return res.status(404).json({ message: 'Cadet not found' });

  let source = await readCadetUploadPhoto(cadet.photo_path);
  if (!source) {
    const previousPhoto = await cadetDao.getCadetPhoto(cadet.id);
    if (previousPhoto) source = { buffer: previousPhoto.photo_data };
  }
  let photo = null;
  if (source) {
    try {
      const jpeg = await renderCadetPhoto(source);
      photo = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    } catch (error) {
      if (!(error instanceof CadetPhotoError)) throw error;
    }
  }

  return res.set('Cache-Control', 'private, no-store').json({
    data: {
      name: cadet.name_as_in_indos_cert,
      cadetId: cadet.cadet_unique_id || cadet.id,
      institute: cadet.institute_name,
      sections: getCurrentCadetCvSections(cadet),
      photo,
      photoUnavailable: Boolean(!photo && (source || cadet.photo_path)),
    },
  });
};

const previewCadetCvSubmission = async (req, res) => {
  const submission = await cadetCvSubmissionDao.findFile(req.params.id, req.params.submissionId);
  if (!submission) return res.status(404).json({ message: 'Submitted CV not found' });
  const { file_data, ...details } = submission;
  const sections = await previewCadetCvTemplate(file_data);
  res.set('Cache-Control', 'private, no-store').json({ data: { ...details, sections } });
};

const downloadCadetCvSubmission = async (req, res) => {
  const submission = await cadetCvSubmissionDao.findFile(req.params.id, req.params.submissionId);
  if (!submission) return res.status(404).json({ message: 'Submitted CV not found' });
  res.set('Cache-Control', 'private, no-store')
    .attachment(submission.original_name)
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .send(submission.file_data);
};

const getCadetPhoto = async (req, res) => {
  try {
    const { id } = req.params;
    const photo = await cadetDao.getCadetPhoto(id);

    if (!photo) {
      return res.status(404).json({ message: 'Photo not found' });
    }

    const mimeType = photo.photo_mime_type || 'image/jpeg';
    res.set('Content-Type', mimeType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(photo.photo_data);
  } catch (error) {
    console.error('Get Cadet Photo Error:', error);
    res
      .status(500)
      .json({ message: 'Error fetching photo', error: error.message });
  }
};

const deleteCadet = async (req, res) => {
  try {
    const { id } = req.params;

    const existingCadet = await cadetDao.getCadetById(id);
    if (!existingCadet) {
      return res.status(404).json({ message: 'Cadet not found' });
    }

    await cadetDao.deleteCadet(id);

    if (req.user && req.user.id) {
      await activityLogDao.createLog(
        req.user.id,
        'DELETE_CADET',
        `Deleted cadet ${existingCadet.name_as_in_indos_cert || 'Unknown'}`,
        req.ip || req.connection.remoteAddress,
      );
    }

    res.json({ message: 'Cadet deleted successfully' });
  } catch (error) {
    console.error('Delete Cadet Error:', error);
    res
      .status(500)
      .json({ message: 'Error deleting cadet', error: error.message });
  }
};

module.exports = {
  getAllCadets,
  importCadets,
  getCadetById,
  getShortlistedCadets,
  getInstituteShortlistedCadets,
  getInstitutePendingRequestSummary,
  getShortlistStats,
  createCadet,
  updateCadet,
  previewCadetPhoto,
  uploadCadetCvTemplate,
  listCadetCvSubmissions,
  getCurrentCadetCv,
  previewCadetCvSubmission,
  downloadCadetCvSubmission,
  getCadetPhoto,
  deleteCadet,
};
