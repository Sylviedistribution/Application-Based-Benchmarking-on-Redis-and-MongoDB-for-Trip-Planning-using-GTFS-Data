// src/queries.js — Trip-planning primitives on Redis (the chosen database)
// plus a CLI demo. Also imported by server.js (API) — one query layer, two frontends.
//
// Each function maps a business question to ONE (or very few) Redis commands,
// which is exactly why Redis was chosen: the data model IS the index.
//
// Run the demo with:  npm run demo

import { createClient } from 'redis';
import { timeToSec, secToTime } from './gtfs.js';

export const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
redis.on('error', (e) => console.error('Redis error:', e.message));

/** Q1 — "Which stops are within `radiusM` meters of (lat, lon)?"  -> GEOSEARCH, one command. */
export async function nearbyStops(lat, lon, radiusM = 800) {
  const found = await redis.geoSearchWith(
    'stops:geo',
    { longitude: lon, latitude: lat },
    { radius: radiusM, unit: 'm' },
    ['DIST'],
    { SORT: 'ASC' }
  );
  // Enrich with the stop name from its HASH (pipelined, still one round-trip).
  const pipe = redis.multi();
  found.forEach((f) => pipe.hGet(`stop:${f.member}`, 'name'));
  const names = await pipe.exec();
  return found.map((f, i) => ({
    stop_id: f.member, name: names[i], distance_m: +(+f.distance).toFixed(0),
  }));
}

/** Q2 — "Next `limit` departures at `stopId` after `hms`?"  -> ZRANGEBYSCORE, one command. */
export async function nextDepartures(stopId, hms, limit = 5) {
  const members = await redis.zRangeByScore(
    `stop:${stopId}:departures`, timeToSec(hms), '+inf', { LIMIT: { offset: 0, count: limit } }
  );
  return members.map((m) => {
    const [trip_id, departure_time, stop_sequence] = m.split('|');
    return { trip_id, departure_time, stop_sequence: +stop_sequence };
  });
}

/** Q3 — "Which stops does `tripId` serve after sequence `afterSeq`?"  -> ZRANGEBYSCORE. */
export async function tripRemainingStops(tripId, afterSeq = 0) {
  const members = await redis.zRangeByScore(`trip:${tripId}:stops`, `(${afterSeq}`, '+inf');
  return members.map((m) => {
    const [stop_id, arrival_time, departure_time] = m.split('|');
    return { stop_id, arrival_time, departure_time };
  });
}

/**
 * Q4 — Plan a DIRECT trip from `fromStop` to `toStop` departing after `hms`.
 * Composition of Q2 + Q3: take each upcoming departure at the origin and keep
 * the first trip that also serves the destination later in its sequence.
 */
export async function planDirectTrip(fromStop, toStop, hms) {
  const departures = await nextDepartures(fromStop, hms, 20);
  for (const dep of departures) {
    const rest = await tripRemainingStops(dep.trip_id, dep.stop_sequence);
    const arrival = rest.find((s) => s.stop_id === toStop);
    if (arrival) {
      const trip = await redis.hGetAll(`trip:${dep.trip_id}`);
      const route = await redis.hGetAll(`route:${trip.route_id}`);
      const duration = timeToSec(arrival.arrival_time) - timeToSec(dep.departure_time);
      return {
        route: `${route.short_name} → ${trip.headsign}`,
        trip_id: dep.trip_id,
        depart: { stop_id: fromStop, time: dep.departure_time },
        arrive: { stop_id: toStop, time: arrival.arrival_time },
        duration: secToTime(duration),
      };
    }
  }
  return null; // No direct trip found (a full planner would now search transfers).
}

// ---------------------------------------------------------------------------
// CLI demo — only runs when this file is executed directly (npm run demo).
// ---------------------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  await redis.connect();

  console.log('\n=== 1. Nearby stops (from Plateau, central Dakar) ===');
  console.table(await nearbyStops(14.674, -17.437, 1200));

  console.log('=== 2. Next departures at Colobane (S2) after 08:30 ===');
  console.table(await nextDepartures('S2', '08:30:00'));

  console.log('=== 3. Plan a direct trip: Gare de Dakar (S1) → Rufisque (S5) after 08:15 ===');
  console.log(await planDirectTrip('S1', 'S5', '08:15:00'));

  console.log('\n=== 4. Plan a direct trip: Petersen (S8) → Guediawaye (S12) after 08:30 ===');
  console.log(await planDirectTrip('S8', 'S12', '08:30:00'));

  await redis.quit();
}
