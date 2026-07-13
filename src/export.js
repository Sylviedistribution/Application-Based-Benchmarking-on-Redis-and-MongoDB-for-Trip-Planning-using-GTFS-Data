// src/export.js — Extract the SAME business query from Redis and from MongoDB
// into two CSV files, so you can show side by side that:
//   1. both engines return IDENTICAL data (correctness / parity), and
//   2. each row carries the per-query latency, showing the cost difference.
//
// Exported query: "all departures at every stop after 08:00, with stop name".
// Output: results/redis_departures.csv and results/mongo_departures.csv
//
// Run with:  npm run export   (after both ingestions)

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { MongoClient } from 'mongodb';
import { readGtfs, timeToSec, RESULTS_DIR } from './gtfs.js';

const AFTER = '08:00:00';
const stopIds = readGtfs('stops.txt').map((s) => s.stop_id);

const toCsv = (rows) => {
  const header = Object.keys(rows[0]).join(',');
  return [header, ...rows.map((r) => Object.values(r).map((v) => `"${v}"`).join(','))].join('\n') + '\n';
};

mkdirSync(RESULTS_DIR, { recursive: true });

// --- Redis extraction --------------------------------------------------------
const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
await redis.connect();

const redisRows = [];
for (const stopId of stopIds) {
  const t0 = performance.now();
  const [name, members] = await Promise.all([
    redis.hGet(`stop:${stopId}`, 'name'),
    redis.zRangeByScore(`stop:${stopId}:departures`, timeToSec(AFTER), '+inf'),
  ]);
  const query_ms = +(performance.now() - t0).toFixed(3);
  for (const m of members) {
    const [trip_id, departure_time] = m.split('|');
    redisRows.push({ source: 'redis', stop_id: stopId, stop_name: name, trip_id, departure_time, query_ms });
  }
}
writeFileSync(join(RESULTS_DIR, 'redis_departures.csv'), toCsv(redisRows));
await redis.quit();

// --- MongoDB extraction ------------------------------------------------------
const mongoClient = new MongoClient(process.env.MONGO_URL || 'mongodb://localhost:27017');
await mongoClient.connect();
const db = mongoClient.db('gtfs');

const mongoRows = [];
for (const stopId of stopIds) {
  const t0 = performance.now();
  const [stop, times] = await Promise.all([
    db.collection('stops').findOne({ stop_id: stopId }),
    db.collection('stop_times')
      .find({ stop_id: stopId, dep_sec: { $gte: timeToSec(AFTER) } })
      .sort({ dep_sec: 1 }).toArray(),
  ]);
  const query_ms = +(performance.now() - t0).toFixed(3);
  for (const st of times) {
    mongoRows.push({
      source: 'mongo', stop_id: stopId, stop_name: stop.name,
      trip_id: st.trip_id, departure_time: st.departure_time, query_ms,
    });
  }
}
writeFileSync(join(RESULTS_DIR, 'mongo_departures.csv'), toCsv(mongoRows));
await mongoClient.close();

// --- Parity check + summary ---------------------------------------------------
const key = (r) => `${r.stop_id}|${r.trip_id}|${r.departure_time}`;
const same = redisRows.length === mongoRows.length &&
  new Set(redisRows.map(key)).size === new Set([...redisRows, ...mongoRows].map(key)).size;
const avg = (rows) => (rows.reduce((a, r) => a + r.query_ms, 0) / rows.length).toFixed(3);

console.log(`Exported ${redisRows.length} rows (Redis) and ${mongoRows.length} rows (MongoDB).`);
console.log(`Data parity: ${same ? 'IDENTICAL results from both engines ✔' : 'MISMATCH ✘ (check ingestion)'}`);
console.log(`Average per-stop query latency -> Redis: ${avg(redisRows)} ms | MongoDB: ${avg(mongoRows)} ms`);
console.log('Open results/redis_departures.csv and results/mongo_departures.csv to compare side by side.');
