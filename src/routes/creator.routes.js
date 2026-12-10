const express = require('express');
const router = express.Router();
const { getTopCreators, getTopCreatorsByPlatform } = require('../controllers/creator.controller');
const { validate } = require('../middleware/validate.middleware');
const { topCreatorsQuery } = require('../validation/schemas');

// Public: creator info is all public data, so the ranking needs no login.
router.get('/top', validate({ query: topCreatorsQuery }), getTopCreators);
router.get('/top/by-platform', validate({ query: topCreatorsQuery }), getTopCreatorsByPlatform);

module.exports = router;
