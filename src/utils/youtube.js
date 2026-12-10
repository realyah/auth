// Read at call time so the key can be changed without reloading (tests)
const config = require('../config');

const API_URL = 'https://www.googleapis.com/youtube/v3/channels';
const MAX_IDS_PER_CALL = 50; // YouTube Data API limit for channels.list

const callChannels = async (params) => {
  const url = `${API_URL}?${new URLSearchParams({ part: 'statistics', key: config.YOUTUBE_API_KEY, ...params })}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(`YouTube API ${res.status}: ${body?.error?.message || res.statusText}`);
  }
  return (await res.json()).items || [];
};

// Subscriber count, or null when the channel hides it
const subscribersOf = (item) =>
  item.statistics?.hiddenSubscriberCount ? null : Number(item.statistics?.subscriberCount ?? 0);

// Look up subscriber counts. Returns Map<channelId, subscribers|null> for ids
// and Map<handle, { channelId, subscribers }> for handles (1 quota unit per call).
const fetchYoutubeStats = async ({ channelIds = [], handles = [] }) => {
  if (!config.YOUTUBE_API_KEY) throw new Error('YOUTUBE_API_KEY is not set');

  const byId = new Map();
  for (let i = 0; i < channelIds.length; i += MAX_IDS_PER_CALL) {
    const items = await callChannels({ id: channelIds.slice(i, i + MAX_IDS_PER_CALL).join(',') });
    for (const item of items) byId.set(item.id, subscribersOf(item));
  }

  // forHandle accepts one handle per call
  const byHandle = new Map();
  for (const handle of handles) {
    const [item] = await callChannels({ forHandle: handle.replace(/^@/, '') });
    if (item) byHandle.set(handle, { channelId: item.id, subscribers: subscribersOf(item) });
  }

  return { byId, byHandle };
};

module.exports = { fetchYoutubeStats };
