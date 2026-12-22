'use strict';
/** The addresses of the CMS that are running, for the M-NVRs (header X-CMS-Peers): an M-NVR whose CMS stops continues with another. */
const { pool } = require('../db');
const cluster = require('./cluster');
const directory = require('./directory');
let cache = { at: 0, v: '' };
async function forTrains() {
  if (Date.now() - cache.at < 15000) return cache.v;
  const urls = new Set(); const own = directory.ownUrl(); if (own) urls.add(own.replace(/\/+$/, ''));
  const rows = (await pool.query(`SELECT url FROM cms_directory WHERE url IS NOT NULL AND reachable AND (forgotten_at IS NULL OR last_seen > forgotten_at)`)).rows;
  for (const r of rows) urls.add(r.url.replace(/\/+$/, ''));
  cache = { at: Date.now(), v: [...urls].join(',') };
  return cache.v;
}
module.exports = { forTrains };
