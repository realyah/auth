const mongoose = require('mongoose');

const PLATFORMS = ['youtube', 'tiktok', 'facebook'];
const LANGUAGES = ['hmong', 'lao', 'thai', 'vietnamese', 'english'];
const FOLLOWER_SOURCES = ['youtube_api', 'manual'];

// A Hmong creator, channel or page on one platform. Someone active on several
// platforms has one document per platform, so each count can be ranked on its own.
const creatorSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  platform: { type: String, required: true, enum: PLATFORMS },
  url: { type: String, trim: true, maxlength: 300, default: '' },

  // YouTube only: the channel id (UC...) or the @handle used to look the channel up.
  // The refresh job stores the channel id once a handle has been resolved.
  youtubeChannelId: { type: String, trim: true, default: null },
  youtubeHandle: { type: String, trim: true, default: null },

  followers: { type: Number, min: 0, default: null },
  followersSource: { type: String, enum: FOLLOWER_SOURCES, default: 'manual' },
  followersUpdatedAt: { type: Date, default: null },

  languages: [{ type: String, enum: LANGUAGES }],
  niche: { type: String, trim: true, lowercase: true, maxlength: 50, default: '' },
  region: { type: String, trim: true, maxlength: 60, default: '' },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
}, {
  timestamps: true,
});

creatorSchema.index({ platform: 1, name: 1 }, { unique: true });
creatorSchema.index({ followers: -1 });
creatorSchema.index({ platform: 1, followers: -1 });

const Creator = mongoose.model('Creator', creatorSchema);

module.exports = Creator;
module.exports.PLATFORMS = PLATFORMS;
module.exports.LANGUAGES = LANGUAGES;
