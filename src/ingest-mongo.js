// src/ingest-mongo.js — Ingest the SAME GTFS feed into MongoDB.
//
// MONGODB DATA MODEL: near 1-to-1 mapping, one collection per GTFS file.
// Unlike Redis, we do not reshape the data for each query — instead we
// DECLARE indexes and let the query planner use them:
//   stops       { stop_id, name, loc: GeoJSON Point }   idx: stop_id, loc(2dsphere)
//   routes      { route_id, ... }                       idx: route_id
//   trips       { trip_id, route_id, headsign }         idx: trip_id
//   stop_times  { trip_id, stop_id, dep_sec, stop_sequence, ... }
//               idx: (stop_id, dep_sec)  and  (trip_id, stop_sequence)
//
// Run with:  npm run ingest:mongo   (MongoDB must be listening on localhost:27017)

import { MongoClient } from 'mongodb';
import { readGtfs, timeToSec } from './gtfs.js';

const client = new MongoClient(process.env.MONGO_URL || 'mongodb://localhost:27017');
await client.connect();
const db = client.db('gtfs');

console.time('MongoDB ingestion');
await db.dropDatabase(); // start clean (remove this line in production!)

// 1) Stops with a GeoJSON location field for the 2dsphere index.
await db.collection('stops').insertMany(
  readGtfs('stops.txt').map((s) => ({
    stop_id: s.stop_id,
    name: s.stop_name,
    loc: { type: 'Point', coordinates: [parseFloat(s.stop_lon), parseFloat(s.stop_lat)] },
  }))
);

// 2) Routes and trips: direct mapping.
await db.collection('routes').insertMany(
  readGtfs('routes.txt').map((r) => ({
    route_id: r.route_id, short_name: r.route_short_name,
    long_name: r.route_long_name, type: r.route_type,
  }))
);
await db.collection('trips').insertMany(
  readGtfs('trips.txt').map((t) => ({
    trip_id: t.trip_id, route_id: t.route_id, headsign: t.trip_headsign,
  }))
);

// 3) Stop times with dep_sec pre-computed (comparable numeric sort key).
await db.collection('stop_times').insertMany(
  readGtfs('stop_times.txt').map((st) => ({
    trip_id: st.trip_id,
    stop_id: st.stop_id,
    arrival_time: st.arrival_time,
    departure_time: st.departure_time,
    dep_sec: timeToSec(st.departure_time),
    stop_sequence: parseInt(st.stop_sequence, 10),
  }))
);

// 4) Indexes — the MongoDB equivalent of the ZSET/GEO structures we hand-built in Redis.
await db.collection('stops').createIndex({ stop_id: 1 }, { unique: true });
await db.collection('stops').createIndex({ loc: '2dsphere' });
await db.collection('trips').createIndex({ trip_id: 1 }, { unique: true });
await db.collection('stop_times').createIndex({ stop_id: 1, dep_sec: 1 });
await db.collection('stop_times').createIndex({ trip_id: 1, stop_sequence: 1 });

console.timeEnd('MongoDB ingestion');
const counts = await Promise.all(
  ['stops', 'routes', 'trips', 'stop_times'].map((c) => db.collection(c).countDocuments())
);
console.log(`OK: ${counts[0]} stops, ${counts[1]} routes, ${counts[2]} trips, ${counts[3]} stop_times ingested with indexes.`);

const dbStats = await db.stats();
console.log('MongoDB storage size:', (dbStats.storageSize / 1024).toFixed(1), 'KB');

await client.close();
