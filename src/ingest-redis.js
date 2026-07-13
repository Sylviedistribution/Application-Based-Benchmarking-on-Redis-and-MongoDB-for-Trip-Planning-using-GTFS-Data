// src/ingest-redis.js — Ingest the GTFS feed into Redis.
//
// REDIS DATA MODEL (the key insight: with Redis, you model FOR the queries):
//   stop:{id}              HASH  -> stop details (name, lat, lon)
//   stops:geo              GEO   -> geospatial index of all stops
//   route:{id}             HASH  -> route details
//   trip:{id}              HASH  -> trip details (route_id, headsign)
//   trip:{id}:stops        ZSET  -> stops of the trip, score = stop_sequence
//   stop:{id}:departures   ZSET  -> departures at the stop, score = time in seconds,
//                                   member = "trip_id|departure_time|stop_sequence"
//
// With this schema, "next departures after 08:30" becomes a SINGLE O(log n)
// ZRANGEBYSCORE — that is the architectural argument for choosing Redis.
//
// Run with:  npm run ingest        (Redis must be listening on localhost:6379)

import { createClient } from 'redis';
import { readGtfs, timeToSec } from './gtfs.js';

const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
redis.on('error', (e) => console.error('Redis error:', e.message));
await redis.connect();

console.time('Redis ingestion');
await redis.flushDb(); // start clean (remove this line in production!)

const stops = readGtfs('stops.txt');
const routes = readGtfs('routes.txt');
const trips = readGtfs('trips.txt');
const stopTimes = readGtfs('stop_times.txt');

// A pipeline (MULTI) batches thousands of commands into one network round-trip.
const pipe = redis.multi();

// 1) Stops: one HASH per stop + one shared geospatial index.
for (const s of stops) {
  pipe.hSet(`stop:${s.stop_id}`, { name: s.stop_name, lat: s.stop_lat, lon: s.stop_lon });
  pipe.geoAdd('stops:geo', {
    longitude: parseFloat(s.stop_lon),
    latitude: parseFloat(s.stop_lat),
    member: s.stop_id,
  });
}

// 2) Routes and trips: simple HASHes for detail lookups.
for (const r of routes) {
  pipe.hSet(`route:${r.route_id}`, {
    short_name: r.route_short_name, long_name: r.route_long_name, type: r.route_type,
  });
}
for (const t of trips) {
  pipe.hSet(`trip:${t.trip_id}`, { route_id: t.route_id, headsign: t.trip_headsign });
}

// 3) Stop times: two hand-built "indexes" as sorted sets.
for (const st of stopTimes) {
  // Departures per stop, sorted by time -> serves "next departures".
  pipe.zAdd(`stop:${st.stop_id}:departures`, {
    score: timeToSec(st.departure_time),
    value: `${st.trip_id}|${st.departure_time}|${st.stop_sequence}`,
  });
  // Stops per trip, sorted by sequence -> serves "where does this vehicle go next?".
  pipe.zAdd(`trip:${st.trip_id}:stops`, {
    score: parseInt(st.stop_sequence, 10),
    value: `${st.stop_id}|${st.arrival_time}|${st.departure_time}`,
  });
}

const replies = await pipe.exec();
console.timeEnd('Redis ingestion');
console.log(
  `OK: ${stops.length} stops, ${routes.length} routes, ${trips.length} trips, ` +
  `${stopTimes.length} stop_times ingested (${replies.length} commands in 1 pipeline).`
);

const mem = await redis.info('memory');
console.log('Redis memory used:', /used_memory_human:(\S+)/.exec(mem)?.[1]);

await redis.quit();
