const express = require('express');
const router = express.Router();
const { getAllLoginEvents } = require('../controllers/loginEvent.controller');
const { requireAuth, requireRole } = require('../middleware/auth.middleware');
const { validate } = require('../middleware/validate.middleware');
const { loginEventsQuery, idParams, createCreatorBody, updateCreatorBody } = require('../validation/schemas');
const {
  createCreator,
  updateCreator,
  deleteCreator,
  refreshCreators,
} = require('../controllers/creator.controller');

// Every admin route needs a logged-in admin
router.use(requireAuth, requireRole('admin'));

router.get('/login-events', validate({ query: loginEventsQuery }), getAllLoginEvents);

// Hmong creators ranking (read side is /api/creators)
router.post('/creators', validate({ body: createCreatorBody }), createCreator);
router.post('/creators/refresh', refreshCreators);
router.put('/creators/:id', validate({ params: idParams, body: updateCreatorBody }), updateCreator);
router.delete('/creators/:id', validate({ params: idParams }), deleteCreator);

module.exports = router;
