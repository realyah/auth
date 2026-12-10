// Load the starting list of Hmong creators (scripts/data/hmong-creators.json).
//   npm run seed-creators             add creators that are not in the database yet
//   npm run seed-creators -- --force  also overwrite existing ones with the file's values
// Counts in the file are estimates from public trackers (late 2025 - Nov 2026). YouTube
// counts are replaced by live numbers when YOUTUBE_API_KEY is set and the server runs.
const mongoose = require('mongoose');
const { MONGODB_URI } = require('../src/config');
const Creator = require('../src/models/creator.model');
const creators = require('./data/hmong-creators.json');

const SEED_DATE = new Date('2026-11-01');

const main = async () => {
  const force = process.argv.includes('--force');
  await mongoose.connect(MONGODB_URI);

  const ops = creators.map((c) => {
    const doc = {
      ...c,
      followersSource: 'manual',
      followersUpdatedAt: c.followers == null ? null : SEED_DATE,
    };
    return {
      updateOne: {
        filter: { platform: c.platform, name: c.name },
        update: force ? { $set: doc } : { $setOnInsert: doc },
        upsert: true,
      },
    };
  });

  const result = await Creator.bulkWrite(ops);
  await mongoose.disconnect();
  const existing = creators.length - result.upsertedCount;
  console.log(force
    ? `Creators: ${result.upsertedCount} added, ${existing} overwritten`
    : `Creators: ${result.upsertedCount} added, ${existing} already present and left unchanged (use --force to overwrite)`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
