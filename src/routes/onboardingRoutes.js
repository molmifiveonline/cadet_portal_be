const express = require('express');
const { authMiddleware } = require('../middleware/authMiddleware');
const { requirePermission } = require('../middleware/permissionMiddleware');
const controller = require('../controllers/onboardingController');

const router = express.Router();
router.use(authMiddleware);
router.get('/', requirePermission('onboarding', 'view'), controller.listOnboarding);
router.get('/documents', requirePermission('onboarding', 'edit'), controller.listDocuments);
router.post('/documents', requirePermission('onboarding', 'edit'), controller.saveDocument);
router.put('/documents/:id', requirePermission('onboarding', 'edit'), controller.saveDocument);
router.put('/:id/documents', requirePermission('onboarding', 'edit'), controller.chooseDocuments);
router.put('/:id/checklist', requirePermission('onboarding', 'edit'), controller.updateChecklist);

module.exports = router;
