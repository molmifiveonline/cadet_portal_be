const assessmentDao = require('../dao/assessmentDao');
const activityLogDao = require('../dao/activityLogDao');
const cadetDao = require('../dao/cadetDao');
const fs = require('fs');
const path = require('path');
const {
  WORKFLOW_PHASES,
  DISPLAY_STATUS,
  buildWorkflowUpdate,
} = require('../services/recruitmentWorkflowService');
const {
  normalizeOptionalScore,
} = require('../services/assessmentScoreService');

const getEssayFilePath = (filename) => {
  if (!filename || filename === '.' || filename === '..' || /[/\\:]/.test(filename) || filename.includes('\0')) {
    return null;
  }
  return path.join(__dirname, '../../uploads', filename);
};

const saveAssessment = async (req, res) => {
  try {
    const { cadet_id } = req.params;
    const {
      assessment_date,
      assessment_time,
      ces_test,
      ces_test_2,
      english_test,
      essay_writing_mark,
      remarks,
      status,
      mark_for_interview,
    } = req.body;

    const normalizedStatus = typeof status === 'string' && status.trim() && status.trim().toLowerCase() !== 'pending' ? status.trim().toLowerCase() : null;

    const assessmentData = {
      cadet_id,
      assessment_date,
      assessment_time,
      ces_test,
      ces_test_2: normalizeOptionalScore(ces_test_2),
      english_test,
      essay_writing_mark,
      remarks,
      status: normalizedStatus,
      mark_for_interview: mark_for_interview == 1,
    };

    // Handle essay upload if file is provided
    if (req.file) {
      assessmentData.essay_data = null;
      assessmentData.essay_mime_type = req.file.mimetype;
      assessmentData.essay_name = req.file.filename;
    }

    const id = await assessmentDao.createOrUpdateAssessment(assessmentData);
    const cadet = await cadetDao.getCadetById(cadet_id);
    const cadetDisplayName =
      cadet?.name_as_in_indos_cert || cadet?.cadet_unique_id || cadet_id;

    // Workflow: keep failed assessments in the assessment queue so they can take attempt 2.
    if (normalizedStatus === 'fail') {
      await cadetDao.updateCadet(
        cadet_id,
        buildWorkflowUpdate({
          phase: WORKFLOW_PHASES.ASSESSMENT,
          result: 'failed',
          rejectionStage: null,
          status: DISPLAY_STATUS.ASSESSMENT,
        }),
      );
    } else if (normalizedStatus === 'pass') {
      if (assessmentData.mark_for_interview) {
        await cadetDao.updateCadet(
          cadet_id,
          buildWorkflowUpdate({
            phase: WORKFLOW_PHASES.INTERVIEW,
            result: 'queued',
            status: DISPLAY_STATUS.ASSESSMENT,
          }),
        );
      } else {
        await cadetDao.updateCadet(
          cadet_id,
          buildWorkflowUpdate({
            phase: WORKFLOW_PHASES.ASSESSMENT,
            result: 'passed',
            status: DISPLAY_STATUS.ASSESSMENT,
          }),
        );
      }
    }

    // Add activity log
    await activityLogDao.createLog(
      req.user.id,
      'Assessment Saved',
      `Assessment for cadet ${cadetDisplayName} has been saved.`,
      req.ip || req.connection.remoteAddress,
    );

    res.status(200).json({
      success: true,
      message: 'Assessment saved successfully',
      data: { id },
    });
  } catch (error) {
    console.error('Error in saveAssessment:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message,
    });
  }
};

const getAssessment = async (req, res) => {
  try {
    const { cadet_id } = req.params;
    const assessment = await assessmentDao.getAssessmentByCadetId(cadet_id);

    if (!assessment) {
      return res.status(404).json({
        success: false,
        message: 'Assessment not found',
      });
    }

    res.status(200).json({
      success: true,
      data: assessment,
    });
  } catch (error) {
    console.error('Error in getAssessment:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message,
    });
  }
};

const downloadEssay = async (req, res) => {
  try {
    const { cadet_id } = req.params;
    const essay = await assessmentDao.getAssessmentEssay(cadet_id);

    if (!essay) {
      return res.status(404).json({
        success: false,
        message: 'Essay not found',
      });
    }

    let data = essay.essay_data;
    if (!data) {
      const filePath = getEssayFilePath(essay.essay_name);
      if (!filePath) {
        return res.status(404).json({ success: false, message: 'Essay not found' });
      }
      try {
        data = await fs.promises.readFile(filePath);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        return res.status(404).json({ success: false, message: 'Essay not found' });
      }
    }

    const filename = path.basename(essay.essay_name || 'essay').replace(/["\\\r\n\x00-\x1F\x7F-\uFFFF]/g, '_');
    res.set({
      'Content-Type': essay.essay_mime_type || 'application/octet-stream',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    });
    res.send(data);
  } catch (error) {
    console.error('Error in downloadEssay:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message,
    });
  }
};

const deleteEssay = async (req, res) => {
  const { cadet_id } = req.params;
  const { expectedName } = req.query;
  if (typeof expectedName !== 'string') {
    return res.status(400).json({ success: false, message: 'The essay file name is required.' });
  }

  try {
    const essay = await assessmentDao.deleteAssessmentEssay(cadet_id, expectedName);
    if (essay?.changed) {
      return res.status(409).json({
        success: false,
        message: 'The essay document changed. Reopen the assessment to see the current file.',
      });
    }

    const filePath = essay?.stored_on_disk ? getEssayFilePath(essay.essay_name) : null;
    if (filePath) {
      try {
        await fs.promises.unlink(filePath);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) {
          console.error('Failed to remove stored essay file:', error);
        }
      }
    }

    if (essay) {
      try {
        await activityLogDao.createLog(
          req.user.id,
          'Assessment Essay Deleted',
          `Deleted the assessment essay for cadet ${cadet_id}.`,
          req.ip || req.connection.remoteAddress,
        );
      } catch (error) {
        console.error('Failed to log essay deletion:', error);
      }
    }

    return res.status(200).json({ success: true, message: 'Essay document deleted.' });
  } catch (error) {
    console.error('Error deleting assessment essay:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete essay document.' });
  }
};

const deleteAssessment = async (req, res) => {
  try {
    const { cadet_id } = req.params;
    const cadet = await cadetDao.getCadetById(cadet_id);
    const cadetDisplayName =
      cadet?.name_as_in_indos_cert || cadet?.cadet_unique_id || cadet_id;
    await assessmentDao.deleteAssessment(cadet_id);

    // Add activity log
    await activityLogDao.createLog(
      req.user.id,
      'Assessment Deleted',
      `Assessment for cadet ${cadetDisplayName} has been deleted.`,
      req.ip || req.connection.remoteAddress,
    );

    res.status(200).json({
      success: true,
      message: 'Assessment deleted successfully',
    });
  } catch (error) {
    console.error('Error in deleteAssessment:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message,
    });
  }
};

module.exports = {
  saveAssessment,
  getAssessment,
  downloadEssay,
  deleteEssay,
  deleteAssessment,
};
