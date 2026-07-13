// src/benchmark.js — Application-based benchmark: Redis vs MongoDB.
//
// Runs the SAME four trip-planning queries against both databases, measures
// per-query latency (avg, p50, p95, p99) and throughput, prints a comparison
// table, and writes the evidence to results/benchmark_results.csv.
//
// This is the file that turns "I chose Redis" into "I chose Redis, and here
// are the numbers". Run with:  npm run bench   (after both ingestions)

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { MongoClient } from 'mongodb';
import { readGtfs, timeToSec, stats, RESULTS_DIR } from './gtfs.js';

const ITERATIONS = parseInt(process.env.ITER || '2000', 10);
const WARMUP = 200;

// --- Connections -----------------------------------------------------------
const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
await redis.connect();
const mongoClient = new MongoClient(process.env.MONGO_URL || 'mongodb://localhost:27017');
await mongoClient.connect();
const db = mongoClient.db('gtfs');

// --- Randomized inputs so the cache cannot favor one single key -------------
const stopIds = readGtfs('stops.txt').map((s) => s.stop_id);
const tripIds = readGtfs('trips.txt').map((t) => t.trip_id);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randTimeSec = () => 8 * 3600 + Math.floor(Math.random() * 3600); // 08:00–09:00

// --- The four business queries, implemented for each engine -----------------
const QUERIES = {
  stop_details: {
    redis: () => redis.hGetAll(`stop:${pick(stopIds)}`),
    mongo: () => db.collection('stops').findOne({ stop_id: pick(stopIds) }),
  },
  next_departures: {
    redis: () => redis.zRangeByScore(
      `stop:${pick(stopIds)}:departures`, randTimeSec(), '+inf',
      { LIMIT: { offset: 0, count: 5 } }
    ),
    mongo: () => db.collection('stop_times')
      .find({ stop_id: pick(stopIds), dep_sec: { $gte: randTimeSec() } })
      .sort({ dep_sec: 1 }).limit(5).toArray(),
  },
  nearby_stops: {
    redis: () => redis.geoSearch(
      'stops:geo', { longitude: -17.437, latitude: 14.674 }, { radius: 1500, unit: 'm' }
    ),
    mongo: () => db.collection('stops').find({
      loc: { $near: {
        $geometry: { type: 'Point', coordinates: [-17.437, 14.674] },
        $maxDistance: 1500,
      } },
    }).toArray(),
  },
  trip_remaining_stops: {
    redis: () => redis.zRangeByScore(`trip:${pick(tripIds)}:stops`, '(1', '+inf'),
    mongo: () => db.collection('stop_times')
      .find({ trip_id: pick(tripIds), stop_sequence: { $gt: 1 } })
      .sort({ stop_sequence: 1 }).toArray(),
  },
};

// --- Measurement loop --------------------------------------------------------
async function measure(fn) {
  for (let i = 0; i < WARMUP; i++) await fn();          // warm caches & JIT
  const samples = new Array(ITERATIONS);
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    await fn();
    samples[i] = performance.now() - t0;
  }
  return stats(samples);
}

console.log(`Benchmarking ${ITERATIONS} iterations per query per database...\n`);
const rows = [];
for (const [name, impl] of Object.entries(QUERIES)) {
  for (const engine of ['redis', 'mongo']) {
    const r = await measure(impl[engine]);
    rows.push({ database: engine, query: name, iterations: ITERATIONS, ...r });
    console.log(`${engine.padEnd(6)} ${name.padEnd(22)} avg=${r.avg_ms}ms  p95=${r.p95_ms}ms  ${r.ops_per_sec} ops/s`);
  }
  const [rd, mg] = rows.slice(-2);
  console.log(`       -> Redis is ~${(mg.avg_ms / rd.avg_ms).toFixed(1)}x faster on "${name}"\n`);
}

// --- Write the CSV evidence --------------------------------------------------
mkdirSync(RESULTS_DIR, { recursive: true });
const header = Object.keys(rows[0]).join(',');
const csv = [header, ...rows.map((r) => Object.values(r).join(','))].join('\n');
const out = join(RESULTS_DIR, 'benchmark_results.csv');
writeFileSync(out, csv + '\n');
console.log(`Results written to ${out} — cite this file as your benchmark evidence.`);

await redis.quit();
await mongoClient.close();
