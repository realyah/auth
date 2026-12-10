const Creator = require('../models/creator.model');
const { fetchYoutubeStats } = require('../utils/youtube');
const config = require('../config');

const HOUR_MS = 60 * 60 * 1000;

// Pull live subscriber counts for every YouTube creator. Facebook and TikTok have no
// public follower API for ordinary apps, so their counts are only changed by admins.
const refreshYoutubeCreators = async () => {
  const creators = await Creator.find({ platform: 'youtube' })
    .select('name youtubeChannelId youtubeHandle')
    .lean();

  const channelIds = creators.map((c) => c.youtubeChannelId).filter(Boolean);
  const handles = creators.filter((c) => !c.youtubeChannelId && c.youtubeHandle).map((c) => c.youtubeHandle);
  const { byId, byHandle } = await fetchYoutubeStats({ channelIds, handles });

  const now = new Date();
  const updates = [];
  const notFound = [];

  for (const c of creators) {
    let set = null;
    if (c.youtubeChannelId && byId.has(c.youtubeChannelId)) {
      set = { followers: byId.get(c.youtubeChannelId) };
    } else if (!c.youtubeChannelId && byHandle.has(c.youtubeHandle)) {
      const { channelId, subscribers } = byHandle.get(c.youtubeHandle);
      set = { followers: subscribers, youtubeChannelId: channelId };
    }

    if (!set) {
      notFound.push(c.name);
      continue;
    }
    // Hidden subscriber counts come back as null: keep the last known number
    if (set.followers === null) delete set.followers;
    else Object.assign(set, { followersSource: 'youtube_api', followersUpdatedAt: now });

    updates.push({ updateOne: { filter: { _id: c._id }, update: { $set: set } } });
  }

  if (updates.length) await Creator.bulkWrite(updates);
  return { checked: creators.length, updated: updates.length, notFound };
};

// Runs at startup and then every CREATOR_REFRESH_HOURS, only when an API key is set
const startCreatorRefreshJob = () => {
  if (!config.YOUTUBE_API_KEY) {
    console.warn('YOUTUBE_API_KEY not set: YouTube creator counts will not refresh automatically.');
    return null;
  }
  const run = () =>
    refreshYoutubeCreators()
      .then(({ updated, notFound }) => {
        console.log(`Creators: refreshed ${updated} YouTube counts`);
        if (notFound.length) console.warn(`Creators: YouTube channels not found: ${notFound.join(', ')}`);
      })
      .catch((error) => console.error('Creator refresh job failed:', error.message));
  run();
  return setInterval(run, config.CREATOR_REFRESH_HOURS * HOUR_MS).unref();
};

module.exports = { refreshYoutubeCreators, startCreatorRefreshJob };
