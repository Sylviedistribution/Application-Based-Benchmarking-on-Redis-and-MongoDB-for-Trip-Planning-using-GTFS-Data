// src/server.js — Minimal HTTP API on top of the Redis query layer (queries.js).
// This is the "simple trip planning application" of checkpoint section 7.
//
// Run with:  npm run serve   then try:
//   http://localhost:3000/nearby?lat=14.674&lon=-17.437&radius=1200
//   http://localhost:3000/departures?stop=S2&after=08:30:00
//   http://localhost:3000/plan?from=S1&to=S5&after=08:15:00

import { createServer } from 'node:http';
import { redis, nearbyStops, nextDepartures, planDirectTrip } from './queries.js';

await redis.connect();
const PORT = process.env.PORT || 3000;

const routes = {
  '/nearby': (q) => nearbyStops(+q.get('lat'), +q.get('lon'), +(q.get('radius') || 800)),
  '/departures': (q) => nextDepartures(q.get('stop'), q.get('after') || '00:00:00', +(q.get('limit') || 5)),
  '/plan': (q) => planDirectTrip(q.get('from'), q.get('to'), q.get('after') || '00:00:00'),
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const handler = routes[url.pathname];
  try {
    if (!handler) throw Object.assign(new Error('Not found'), { code: 404 });
    const t0 = performance.now();
    const data = await handler(url.searchParams);
    const took_ms = +(performance.now() - t0).toFixed(3); // show Redis speed in every response
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ took_ms, data }, null, 2));
  } catch (e) {
    res.writeHead(e.code || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}).listen(PORT, () => console.log(`Trip planner API ready on http://localhost:${PORT}`));
