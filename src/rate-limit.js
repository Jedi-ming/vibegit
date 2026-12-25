'use strict';

const buckets = new Map();
const CLEANUP_INTERVAL_MS = 60 * 1000;

const timer = setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, entry] of buckets) {
    if (entry.windowStart < cutoff) buckets.delete(key);
  }
}, CLEANUP_INTERVAL_MS);
if (typeof timer.unref === 'function') timer.unref();

function checkRate(key, limit, windowMs) {
  const nowMs = Date.now();
  const max = Number(limit);
  const win = Number(windowMs);
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(win) || win <= 0) return false;
  const k = String(key);
  let entry = buckets.get(k);
  if (!entry || nowMs - entry.windowStart >= win || nowMs < entry.windowStart) {
    entry = { windowStart: nowMs, hits: [nowMs] };
    buckets.set(k, entry);
    return true;
  }
  const cutoff = nowMs - win;
  let i = 0;
  while (i < entry.hits.length && entry.hits[i] <= cutoff) i++;
  if (i > 0) entry.hits.splice(0, i);
  if (entry.hits.length >= max) return false;
  entry.hits.push(nowMs);
  return true;
}

function resetRateLimits() {
  buckets.clear();
}

module.exports = { checkRate, resetRateLimits };
