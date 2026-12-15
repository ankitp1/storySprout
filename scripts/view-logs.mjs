#!/usr/bin/env node
/**
 * Fetches recent StorySprout diagnostic logs from the Cloudflare Worker + D1
 * collector (iPad legacy player, modern web app, and R2 sync runs).
 *
 * Examples:
 *   npm run logs
 *   npm run logs -- --problems
 *   npm run logs -- --app=legacy --limit=50
 *   npm run logs -- --device=ipad-xxxx
 *   npm run logs -- --q=download
 */

import fs from 'node:fs';
import path from 'node:path';

// Load .env if present
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[k]) process.env[k] = v;
  }
}

const rawEndpoint = process.env.LOG_ENDPOINT || 'https://storysprout-logs.storysprout.workers.dev/log';
const baseUrl = rawEndpoint.replace(/\/v1\/log$|\/log$/, '');
const adminKey = process.env.LOG_ADMIN_KEY;

if (!adminKey) {
  console.error('Missing LOG_ADMIN_KEY in .env');
  process.exit(1);
}

const args = process.argv.slice(2);
const params = new URLSearchParams({ key: adminKey });
let asJson = false;

for (const arg of args) {
  if (arg === '--problems') params.set('level', 'problems');
  else if (arg === '--errors') params.set('level', 'error');
  else if (arg === '--json') asJson = true;
  else if (arg.startsWith('--')) {
    const [k, ...rest] = arg.slice(2).split('=');
    if (rest.length) params.set(k, rest.join('='));
  }
}
if (!params.has('limit')) params.set('limit', '60');

const url = `${baseUrl}/logs?${params.toString()}`;
const res = await fetch(url);
if (!res.ok) {
  console.error(`Log query failed: HTTP ${res.status} ${await res.text()}`);
  process.exit(1);
}
const data = await res.json();

if (asJson) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

const COLOR = {
  error: '\x1b[31m',
  warn: '\x1b[33m',
  info: '\x1b[36m',
  debug: '\x1b[90m',
  reset: '\x1b[0m',
  dim: '\x1b[2m',
};

const rows = (data.logs || []).slice().reverse();
if (rows.length === 0) {
  console.log('No matching log entries found.');
  process.exit(0);
}

console.log(`Showing ${rows.length} log entries (oldest -> newest):\n`);
for (const r of rows) {
  const c = COLOR[r.level] || '';
  const ts = (r.ts || r.received_at || '').replace('T', ' ').replace('Z', '');
  const who = [r.app, r.device_id].filter(Boolean).join('/');
  console.log(`${COLOR.dim}${ts}${COLOR.reset} ${c}${String(r.level || '').toUpperCase().padEnd(5)}${COLOR.reset} [${who}] ${r.event || '-'}: ${r.message || ''}`);
  if (r.ctx) console.log(`  ${COLOR.dim}ctx: ${r.ctx}${COLOR.reset}`);
  if (r.stack) console.log(`  ${COLOR.dim}stack: ${r.stack.split('\n').slice(0, 4).join(' | ')}${COLOR.reset}`);
}
