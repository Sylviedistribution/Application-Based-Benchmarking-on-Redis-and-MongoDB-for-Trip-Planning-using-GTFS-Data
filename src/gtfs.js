// src/gtfs.js — Shared utilities: GTFS CSV parsing and time conversion.
// Used by every other module (ingestion, queries, benchmark, export).
import { readFileSync } from 'node:fs';
import { parse } from 'csv-parse/sync';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = join(ROOT, 'data');
export const RESULTS_DIR = join(ROOT, 'results');

/** Read a GTFS file (CSV) and return an array of plain objects. */
export function readGtfs(file) {
  const raw = readFileSync(join(DATA_DIR, file), 'utf8');
  return parse(raw, { columns: true, skip_empty_lines: true, trim: true });
}

/** "08:07:00" -> 29220 (seconds since midnight). GTFS allows times > 24:00:00. */
export function timeToSec(hms) {
  const [h, m, s] = hms.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

/** 29220 -> "08:07:00" */
export function secToTime(sec) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(sec / 3600))}:${p(Math.floor((sec % 3600) / 60))}:${p(sec % 60)}`;
}

/** Compute latency percentiles from an array of samples (ms). */
export function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    avg_ms: +avg.toFixed(4),
    p50_ms: +pct(50).toFixed(4),
    p95_ms: +pct(95).toFixed(4),
    p99_ms: +pct(99).toFixed(4),
    ops_per_sec: Math.round(1000 / avg),
  };
}
