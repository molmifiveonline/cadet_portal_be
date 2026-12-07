const express = require('express');
const router = express.Router();
const {
  getAllCadets,
  getCadetById,
  importCadets,
  createCadet,
  getShortlistedCadets,
  getInstituteShortlistedCadets,
  getInstitutePendingRequestSummary,
  getShortlistStats,
  updateCadet,
  previewCadetPhoto,
  uploadCadetCvTemplate,
  listCadetCvSubmissions,
  getCurrentCadetCv,
  previewCadetCvSubmission,
  downloadCadetCvSubmission,
  getCadetPhoto,
  deleteCadet,
} = require('../controllers/cadetController');
const { authMiddleware } = require('../middleware/authMiddleware');
const { requirePermission, requireAnyPermission } = require('../middleware/permissionMiddleware');
const {
  blockInstitute,
  isInstituteUser,
  requireInstituteCadetOwnership,
  requireInstitutePendingDetailEditAccess,
} = require('../middleware/instituteOwnershipMiddleware');
const upload = require('../middleware/uploadMiddleware');

const allowInstituteOrPermission = (module, action) => async (req, res, next) => {
  if (isInstituteUser(req.user)) {
    return next();
  }

  return requirePermission(module, action)(req, res, next);
};
const canPreparePhoto = requireAnyPermission([['cadets', 'create'], ['cadets', 'edit']]);

// All routes are scoped to /api/cadets by index.js

router.get(
  '/',
  authMiddleware,
  requirePermission('cadets', 'view'),
  getAllCadets,
);

// Create cadet
router.post(
  '/',
  authMiddleware,
  requirePermission('cadets', 'create'),
  upload.cadetPhoto.single('photo'),
  createCadet,
);

router.post(
  '/photo-preview',
  authMiddleware,
  (req, res, next) => isInstituteUser(req.user) ? next() : canPreparePhoto(req, res, next),
  upload.cadetPhoto.single('photo'),
  previewCadetPhoto,
);

router.post(
  '/import',
  authMiddleware,
  requirePermission('cadets', 'create'),
  upload.memory.single('excelFile'),
  importCadets,
);

// Shortlist routes
router.get(
  '/shortlisted',
  authMiddleware,
  requirePermission('cadets', 'view'),
  getShortlistedCadets,
);

// Institute-specific shortlist route (auto-scoped by JWT, no permission check needed)
router.get(
  '/institute-shortlisted',
  authMiddleware,
  getInstituteShortlistedCadets,
);

router.get(
  '/institute-pending-summary',
  authMiddleware,
  getInstitutePendingRequestSummary,
);

router.get(
  '/shortlisted/stats',
  authMiddleware,
  requirePermission('cadets', 'view'),
  getShortlistStats,
);

// Serve cadet photo from DB (no auth needed for <img> tags)
router.get('/:id/photo', getCadetPhoto);

const viewSubmittedCv = [authMiddleware, blockInstitute(), requirePermission('cadets', 'view')];
router.get('/:id/cv-profile', ...viewSubmittedCv, getCurrentCadetCv);
router.get('/:id/cv-submissions', ...viewSubmittedCv, listCadetCvSubmissions);
router.get('/:id/cv-submissions/:submissionId', ...viewSubmittedCv, previewCadetCvSubmission);
router.get('/:id/cv-submissions/:submissionId/download', ...viewSubmittedCv, downloadCadetCvSubmission);

router.post(
  '/:id/cv-template-upload',
  authMiddleware,
  allowInstituteOrPermission('cadets', 'edit'),
  requireInstituteCadetOwnership('id'),
  requireInstitutePendingDetailEditAccess('id'),
  upload.memory.fields([{ name: 'file', maxCount: 1 }, { name: 'photo', maxCount: 1 }]),
  uploadCadetCvTemplate,
);

router.get(
  '/:id',
  authMiddleware,
  allowInstituteOrPermission('cadets', 'view'),
  requireInstituteCadetOwnership('id'),
  getCadetById,
);

// Update cadet
router.put(
  '/:id',
  authMiddleware,
  allowInstituteOrPermission('cadets', 'edit'),
  requireInstituteCadetOwnership('id'),
  requireInstitutePendingDetailEditAccess('id'),
  upload.cadetPhoto.single('photo'),
  updateCadet,
);

// Delete cadet
router.delete(
  '/:id',
  authMiddleware,
  blockInstitute('Institute users are not allowed to delete cadets'),
  requirePermission('cadets', 'delete'),
  deleteCadet,
);

module.exports = router;
