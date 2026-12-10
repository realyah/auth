const Creator = require('../models/creator.model');
const { refreshYoutubeCreators } = require('../jobs/creatorRefresh');
const { logSecurityEvent } = require('../utils/securityLogger');
const config = require('../config');

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const serializeCreator = (c, rank) => ({
  ...(rank !== undefined && { rank }),
  id: c._id,
  name: c.name,
  platform: c.platform,
  url: c.url || null,
  followers: c.followers,
  followersSource: c.followersSource,
  followersUpdatedAt: c.followersUpdatedAt,
  languages: c.languages,
  niche: c.niche || null,
  region: c.region || null,
  notes: c.notes || null,
});

// GET /api/creators/top?platform=&language=&niche=&region=&limit=20
// Hmong creators ranked by follower count, across all platforms or one.
// Creators without a known count are left out of the ranking.
const getTopCreators = async (req, res, next) => {
  try {
    const { platform, language, niche, region, limit } = req.validated.query;
    const filter = { followers: { $ne: null } };
    if (platform) filter.platform = platform;
    if (language) filter.languages = language;
    if (niche) filter.niche = niche;
    if (region) filter.region = { $regex: escapeRegex(region), $options: 'i' };

    const creators = await Creator.find(filter)
      .sort({ followers: -1, name: 1 })
      .limit(limit)
      .lean();

    res.json({
      count: creators.length,
      creators: creators.map((c, i) => serializeCreator(c, i + 1)),
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/creators/top/by-platform?limit=10
// The top N on each platform, side by side.
const getTopCreatorsByPlatform = async (req, res, next) => {
  try {
    const { limit } = req.validated.query;
    const lists = await Promise.all(
      Creator.PLATFORMS.map((platform) =>
        Creator.find({ platform, followers: { $ne: null } }).sort({ followers: -1, name: 1 }).limit(limit).lean()
      )
    );
    res.json(Object.fromEntries(
      Creator.PLATFORMS.map((platform, i) => [platform, lists[i].map((c, r) => serializeCreator(c, r + 1))])
    ));
  } catch (error) {
    next(error);
  }
};

// ---------- Admin ----------

// A count entered by hand is marked manual and dated now
const withManualCount = (data) =>
  data.followers === undefined
    ? data
    : { ...data, followersSource: 'manual', followersUpdatedAt: data.followers === null ? null : new Date() };

const normalizeHandle = (data) =>
  data.youtubeHandle ? { ...data, youtubeHandle: `@${data.youtubeHandle.replace(/^@/, '')}` } : data;

// POST /api/admin/creators
const createCreator = async (req, res, next) => {
  try {
    const data = normalizeHandle(withManualCount(req.validated.body));
    if (data.platform !== 'youtube' && (data.youtubeChannelId || data.youtubeHandle)) {
      return res.status(400).json({ error: 'youtubeChannelId and youtubeHandle are only for YouTube creators' });
    }
    const creator = await Creator.create(data);
    logSecurityEvent('admin.creator_created', { req, level: 'info', userId: req.user.userId, creatorId: String(creator._id) });
    res.status(201).json({ creator: serializeCreator(creator) });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'A creator with this name already exists on this platform' });
    }
    next(error);
  }
};

// PUT /api/admin/creators/:id
const updateCreator = async (req, res, next) => {
  try {
    const { id } = req.validated.params;
    const creator = await Creator.findById(id);
    if (!creator) return res.status(404).json({ error: 'Creator not found' });

    const data = normalizeHandle(withManualCount(req.validated.body));
    if (creator.platform !== 'youtube' && (data.youtubeChannelId || data.youtubeHandle)) {
      return res.status(400).json({ error: 'youtubeChannelId and youtubeHandle are only for YouTube creators' });
    }
    // A new handle must be resolved again, so drop the old channel id
    if (data.youtubeHandle && data.youtubeChannelId === undefined) data.youtubeChannelId = null;

    creator.set(data);
    await creator.save();
    logSecurityEvent('admin.creator_updated', { req, level: 'info', userId: req.user.userId, creatorId: id });
    res.json({ creator: serializeCreator(creator) });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'A creator with this name already exists on this platform' });
    }
    next(error);
  }
};

// DELETE /api/admin/creators/:id
const deleteCreator = async (req, res, next) => {
  try {
    const { id } = req.validated.params;
    const creator = await Creator.findByIdAndDelete(id);
    if (!creator) return res.status(404).json({ error: 'Creator not found' });
    logSecurityEvent('admin.creator_deleted', { req, level: 'info', userId: req.user.userId, creatorId: id });
    res.json({ deleted: { id: creator._id, name: creator.name, platform: creator.platform } });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/creators/refresh — pull live YouTube subscriber counts now
const refreshCreators = async (req, res, next) => {
  try {
    if (!config.YOUTUBE_API_KEY) {
      return res.status(503).json({ error: 'YOUTUBE_API_KEY is not configured on the server' });
    }
    const result = await refreshYoutubeCreators();
    res.json(result);
  } catch (error) {
    if (error.message.startsWith('YouTube API')) {
      return res.status(502).json({ error: error.message });
    }
    next(error);
  }
};

module.exports = {
  getTopCreators,
  getTopCreatorsByPlatform,
  createCreator,
  updateCreator,
  deleteCreator,
  refreshCreators,
};
