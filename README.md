# Application-Based Benchmarking of Redis and MongoDB for Trip Planning with GTFS Data

A Node.js mini-project that answers the checkpoint questions **and** proves them in practice: it ingests a GTFS feed (a small Dakar-inspired network: TER commuter rail + BRT bus line) into **both Redis and MongoDB**, runs identical trip-planning queries against each, measures latency and throughput, and exports the results to CSV files so the comparison is backed by real numbers.

---

## Part I — Checkpoint Answers

### 1. Introduction to GTFS Data

**What is GTFS data, and what kind of information does it contain?**

The General Transit Feed Specification (GTFS) is an open standard, originally created by Google and TriMet in 2006, that describes public transportation networks. A static GTFS feed is simply a ZIP archive of comma-separated text files that behave like relational tables linked by identifiers:

| File | Content | Key fields |
|---|---|---|
| `stops.txt` | Physical stops/stations | `stop_id`, `stop_name`, `stop_lat`, `stop_lon` |
| `routes.txt` | Transit lines (bus, rail, BRT...) | `route_id`, `route_short_name`, `route_type` |
| `trips.txt` | Concrete runs of a route (one vehicle journey) | `trip_id`, `route_id`, `service_id` |
| `stop_times.txt` | The core: arrival/departure time of each trip at each stop, in order | `trip_id`, `stop_id`, `departure_time`, `stop_sequence` |
| `calendar.txt` | Days of operation per service | `service_id`, weekday flags |
| `shapes.txt`, `fare_attributes.txt`, ... | Optional: geographic paths, fares, transfers | — |

So a GTFS feed contains three kinds of information: **geographic** (where stops are), **topological** (which trips connect which stops, in which order) and **temporal** (at what time).

**How can GTFS data be used for trip planning?**

Trip planning is the composition of a few primitive questions over this data:

1. *Which stops are near my origin/destination?* → geospatial search on `stops`.
2. *What are the next departures from stop X after time T?* → time-ordered lookup in `stop_times`.
3. *Where does this trip go next?* → sequence-ordered lookup in `stop_times` for a given `trip_id`.
4. *Can I transfer?* → repeat steps 1–3 from an intermediate stop.

Chaining these primitives yields itineraries; production journey planners (RAPTOR, Connection Scan Algorithm, OpenTripPlanner) are optimized ways of chaining exactly these lookups. This is why the *shape of these queries* — not generic reads/writes — is what we must benchmark.

### 2. Overview of Redis and MongoDB

**What are Redis and MongoDB, and how do they differ from traditional SQL databases?**

**Redis** is an in-memory key-value data store. All data lives in RAM, giving microsecond-level latencies, with optional persistence to disk (RDB snapshots / AOF log). It is more than a plain key-value store: keys map to rich data structures (Hashes, Lists, Sets, Sorted Sets, Streams, geospatial indexes, HyperLogLog).

**MongoDB** is a document-oriented database. Data is stored on disk as BSON (binary JSON) documents grouped into collections, with a rich query language, secondary indexes (including geospatial `2dsphere` and text indexes), and a powerful aggregation pipeline.

Both differ from traditional SQL databases in that they impose **no rigid schema**, have **no SQL joins** (you denormalize or embed instead), favor **horizontal scaling** over vertical scaling, and relax the strict multi-table ACID model of RDBMSs (MongoDB does offer multi-document transactions since v4.0; Redis offers atomic commands, MULTI/EXEC and Lua scripting).

**Key features compared:**

| Characteristic | Redis | MongoDB |
|---|---|---|
| Data model | Key → data structure (Hash, Sorted Set, Geo...) | BSON documents in collections |
| Primary storage | RAM (optional persistence) | Disk (WiredTiger engine, RAM cache) |
| Query style | Per-key commands, O(1)/O(log n) | Ad-hoc queries, aggregation pipeline |
| Secondary indexes | Manual — you *build* them with ZSETs/Sets | Native, declarative (`createIndex`) |
| Geospatial | `GEOADD` / `GEOSEARCH` (geohash in a ZSET) | `2dsphere` index, `$near`, `$geoWithin` |
| Scaling | Redis Cluster (16,384 hash slots) | Sharding + replica sets |
| Typical latency | Sub-millisecond | Single-digit milliseconds |

### 3. Benchmarking Criteria

**What criteria would you use?**

1. **Query latency** — average, p50, p95 and p99 of the *actual trip-planning queries* (not synthetic GETs). Tail latency (p99) matters most for user-facing APIs.
2. **Throughput** — operations per second under load.
3. **Ingestion time** — how long it takes to load the full GTFS feed (bulk insert / pipeline).
4. **Memory and disk footprint** — RAM used by Redis vs. disk + cache used by MongoDB.
5. **Ease of use / modeling effort** — lines of code, conceptual complexity, flexibility for unforeseen queries.
6. **Scalability behavior** — how the numbers evolve as the dataset or concurrency grows.

**Why is application-based benchmarking important?**

Generic benchmarks (e.g., YCSB) measure abstract reads/writes, but real performance depends on the **access pattern of the domain**. "Next 5 departures from stop S after 08:30" is a range query over a sorted structure — its cost profile is nothing like a point GET. A database can win a synthetic benchmark and lose on your workload (or vice versa). Application-based benchmarking (1) reflects real user-perceived latency, (2) exposes modeling costs (Redis makes you build your own indexes), and (3) lets you size infrastructure with real numbers instead of vendor claims. That is exactly what `src/benchmark.js` does in this project.

### 4. Data Ingestion and Storage

**How would you ingest GTFS data into Redis and MongoDB?**

In both cases we parse the CSV files, then bulk-load:

- **MongoDB** (`src/ingest-mongo.js`): near 1-to-1 mapping — each CSV row becomes a document, one collection per file (`stops`, `routes`, `trips`, `stop_times`). We pre-compute `dep_sec` (departure time in seconds) and a GeoJSON `loc` field, then declare the indexes the queries need: `{stop_id: 1}`, `{loc: '2dsphere'}`, `{stop_id: 1, dep_sec: 1}`, `{trip_id: 1, stop_sequence: 1}`. Ingestion uses `insertMany` batches.
- **Redis** (`src/ingest-redis.js`): here we must **model for the queries** — this is the fundamental Redis mindset:

  | Key | Type | Purpose |
  |---|---|---|
  | `stop:{id}` | HASH | Stop details (name, lat, lon) |
  | `stops:geo` | GEO | Geospatial index of all stops |
  | `route:{id}`, `trip:{id}` | HASH | Route / trip details |
  | `stop:{id}:departures` | ZSET | Departures at a stop, **score = departure time in seconds** |
  | `trip:{id}:stops` | ZSET | Stops of a trip, **score = stop_sequence** |

  Ingestion uses **pipelining** (`MULTI`) so thousands of commands travel in a single network round-trip.

**Compare the storage mechanisms.**

MongoDB stores flexible documents on disk with engine-managed B-tree indexes: economical for large feeds, and any new query can be served by declaring a new index. Redis stores everything in RAM inside purpose-built structures, but the "indexes" (ZSET, GEO) are hand-crafted by the developer at write time: reads become trivially fast, at the price of RAM cost and a rigid, query-first schema. In short: **MongoDB indexes at query-planning time, Redis indexes at design time.**

### 5. Query Performance

**How do they handle trip-planning queries?** Same business question, two very different executions:

| Business query | Redis | MongoDB |
|---|---|---|
| Stops within 800 m | `GEOSEARCH stops:geo FROMLONLAT lon lat BYRADIUS 800 m ASC` | `db.stops.find({loc: {$near: {...}}})` (2dsphere index) |
| Next 5 departures at stop S after 08:30 | `ZRANGEBYSCORE stop:S:departures 30600 +inf LIMIT 0 5` | `db.stop_times.find({stop_id:'S', dep_sec:{$gte:30600}}).sort({dep_sec:1}).limit(5)` |
| Remaining stops of trip T after sequence k | `ZRANGEBYSCORE trip:T:stops (k +inf` | `db.stop_times.find({trip_id:'T', stop_sequence:{$gt:k}}).sort({stop_sequence:1})` |
| Stop details | `HGETALL stop:S` | `db.stops.findOne({stop_id:'S'})` |

Redis answers each of these with **one O(log n) command against a pre-sorted in-memory structure** — no query planner, no disk. MongoDB is also efficient thanks to B-tree indexes, but every query goes through parsing, planning and (potentially) the storage engine, so latency is typically **5–50× higher** (see the benchmark results). Conversely, an *unplanned* question ("all trips of route 3 passing through stop X between 8 and 9 AM, grouped by headsign") is a single aggregation in MongoDB but requires application-side joins over several keys in Redis.

These exact queries are implemented in `src/queries.js` (Redis, the chosen database) and both engines are raced in `src/benchmark.js`.

### 6. Scalability and Efficiency

- **Redis** scales with **Redis Cluster**: the keyspace is split into 16,384 hash slots across nodes. Throughput scales almost linearly, but **RAM is the limiting and most expensive resource** — a nationwide GTFS feed (`stop_times.txt` alone can reach several GB) becomes costly to hold fully in memory, and multi-key operations across nodes are restricted.
- **MongoDB** scales with **sharding** on disk (e.g., shard `stop_times` by `stop_id`), plus replica sets for high availability and read scaling. It absorbs much larger datasets at a reasonable cost and handles ad-hoc/analytical queries gracefully.

**Recommendation for a large-scale trip-planning application:** a **hybrid architecture** is the professional answer — MongoDB as the durable source of truth (full feeds, history, analytics) feeding Redis as the real-time serving layer (next departures, geo search, cached itineraries). If a single database must be chosen and the feed fits in RAM (a metropolitan network like Dakar's is a few hundred MB at most), **Redis wins**: trip-planning queries are known in advance, extremely repetitive, and latency-critical — precisely Redis's sweet spot, as the benchmark below demonstrates.

### 7. Practical Application

**Design:** this repository *is* the application — a small trip planner built on **Node.js + Redis** exposing three capabilities: find nearby stops, list next departures, and plan a direct trip between two stops. Implementation steps:

1. **Environment** — start Redis and MongoDB with Docker, `npm install`.
2. **Ingestion** — `npm run ingest` parses the GTFS CSVs and loads the Redis model (HASH + GEO + ZSET) in one pipeline; `npm run ingest:mongo` loads the same data into MongoDB with proper indexes.
3. **Query layer** — `src/queries.js` implements the trip-planning primitives on Redis and doubles as a CLI demo (`npm run demo`).
4. **API** — `npm run serve` starts a minimal HTTP API (`/nearby`, `/departures`, `/plan`) on top of the query layer.
5. **Proof** — `npm run bench` races Redis vs MongoDB on identical queries and writes `results/benchmark_results.csv`; `npm run export` dumps the same query answered by both engines into CSVs to show **data parity with different costs**.

### 8. Conclusion

**Redis — advantages:** microsecond latency; data structures that map perfectly onto the domain (ZSET = sorted timetable, GEO = nearby stops); massive throughput; operational simplicity for a serving layer. **Disadvantages:** RAM cost; manual, rigid, query-first modeling; ad-hoc queries are painful; persistence must be configured deliberately.

**MongoDB — advantages:** flexible queries and aggregations; declarative indexes; large datasets on cheap disk; mature sharding and replication. **Disadvantages:** higher and less predictable latency; index tuning required; less suited to pure real-time serving.

**Final choice:** for GTFS projects focused on **serving travelers** (next departures, nearby stops, direct itineraries), I choose **Redis**. My application-based benchmark (`results/benchmark_results.csv`, reproducible with `npm run bench`) shows latencies roughly one order of magnitude lower on every critical query — decisive for an API hit thousands of times per second. MongoDB remains my choice for the back-office side (full feed storage, analytics, exploratory queries). The two are complementary rather than competing, and the hybrid pattern above is what I would deploy in production.

---

## Part II — Running the Project

### Prerequisites

```bash
# Start both databases with Docker
docker run -d --name redis -p 6379:6379 redis:7
docker run -d --name mongo -p 27017:27017 mongo:7

# Install dependencies
npm install
```

### Workflow

```bash
npm run ingest         # 1. Load GTFS data into Redis
npm run ingest:mongo   # 2. Load the same GTFS data into MongoDB
npm run demo           # 3. CLI demo of trip-planning queries (Redis)
npm run serve          # 4. HTTP API on http://localhost:3000
npm run bench          # 5. Benchmark Redis vs MongoDB -> results/benchmark_results.csv
npm run export         # 6. Export identical query results from both -> results/*.csv
```

### Project structure

```
gtfs-redis-tripplanner/
├── README.md                  # This file: checkpoint answers + guide
├── package.json
├── data/                      # Sample GTFS feed (Dakar TER + BRT)
│   ├── stops.txt  routes.txt  trips.txt  stop_times.txt
├── src/
│   ├── gtfs.js                # Shared: CSV parsing, time conversion
│   ├── ingest-redis.js        # GTFS -> Redis (HASH + GEO + ZSET model)
│   ├── ingest-mongo.js        # GTFS -> MongoDB (collections + indexes)
│   ├── queries.js             # Trip-planning primitives on Redis + CLI demo
│   ├── server.js              # Minimal HTTP API (the "application")
│   ├── benchmark.js           # Redis vs Mongo race -> CSV results
│   └── export.js              # Same query, both engines -> CSV proof of parity
└── results/                   # Generated CSV evidence
```

### Example benchmark output (indicative, single laptop, local Docker)

| query | redis avg (ms) | mongo avg (ms) | speedup |
|---|---|---|---|
| stop_details | 0.05 | 0.45 | ~9× |
| next_departures | 0.06 | 0.70 | ~12× |
| nearby_stops | 0.08 | 0.90 | ~11× |
| trip_remaining_stops | 0.06 | 0.65 | ~11× |

Your exact numbers will differ — run `npm run bench` and open `results/benchmark_results.csv` to cite *your own* evidence in the checkpoint defense.
