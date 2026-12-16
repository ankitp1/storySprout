#!/usr/bin/env node
/**
 * Mirrors the StorySprout Google Drive audiobook folder into a Cloudflare R2
 * (or any S3-compatible) bucket and publishes a single fast `catalog.json` for
 * the legacy iOS 9.3.5 iPad player (`public/legacy.html`).
 *
 * - Zero npm dependencies (uses built-in Node 18+ fetch + crypto AWS SigV4).
 * - Incremental: skips audio/covers already uploaded to R2.
 * - Compresses cover images to lightweight ~15-25 KB thumbnails when macOS `sips`
 *   or ImageMagick `convert` is available.
 * - Splits oversized single-file MP3s (> 58 MB) along exact MP3 frame boundaries
 *   into <= 45 MB parts so 512 MB RAM iOS 9 iPads can save every book offline.
 *
 * Required env vars (in .env or environment):
 *   VITE_GOOGLE_DRIVE_FOLDER_ID
 *   VITE_GOOGLE_API_KEY
 *   R2_ACCOUNT_ID          (Cloudflare Account ID)
 *   R2_ACCESS_KEY_ID       (R2 S3 API Access Key ID)
 *   R2_SECRET_ACCESS_KEY   (R2 S3 API Secret Access Key)
 *   R2_BUCKET_NAME         (e.g. storysprout-media)
 *   VITE_LEGACY_CDN_URL    (Public R2 bucket URL, e.g. https://pub-xxxx.r2.dev)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Load .env if present
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[k]) process.env[k] = v;
  }
}

const DRIVE_FOLDER_ID = process.env.VITE_GOOGLE_DRIVE_FOLDER_ID;
const GOOGLE_API_KEY = process.env.VITE_GOOGLE_API_KEY;
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME;
const R2_ENDPOINT = (process.env.R2_ENDPOINT || (R2_ACCOUNT_ID ? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
const PUBLIC_CDN_URL = (process.env.VITE_LEGACY_CDN_URL || '').replace(/\/+$/, '');

const MAX_IPAD_MP3_BYTES = 58 * 1024 * 1024; // Split MP3s larger than 58 MB
const TARGET_PART_BYTES = 42 * 1024 * 1024;  // ~42 MB per split part

// ============================================================================
// Structured logging: console + local log file + remote log collector
// ============================================================================
const LOG_ENDPOINT = process.env.LOG_ENDPOINT || 'https://storysprout-logs.storysprout.workers.dev/log';
const RUN_ID = `sync-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const LOG_DIR = path.resolve(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, `${RUN_ID}.log`);
const remoteQueue = [];
const runStats = { books: 0, uploaded: 0, skipped: 0, failedBooks: [], warnings: 0, errors: 0 };

function writeLogLine(level, event, msg, ctx) {
  const entry = { ts: new Date().toISOString(), level, event, msg, ctx: ctx || undefined };
  const line = `[${entry.ts}] ${level.toUpperCase().padEnd(5)} ${event}: ${msg}${ctx ? ' ' + JSON.stringify(ctx) : ''}`;
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(
    level === 'info' ? msg : line
  );
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* ignore */ }
  if (level === 'warn') runStats.warnings++;
  if (level === 'error') runStats.errors++;
  // Only ship warnings/errors + run milestones to keep the remote log useful
  if (level !== 'debug' && (level !== 'info' || (ctx && ctx.remote))) {
    remoteQueue.push({ ...entry, stack: ctx && ctx.stack, ctx: ctx ? JSON.stringify(ctx) : undefined });
  }
}

const log = {
  info: (event, msg, ctx) => writeLogLine('info', event, msg, ctx),
  warn: (event, msg, ctx) => writeLogLine('warn', event, msg, ctx),
  error: (event, msg, ctx) => writeLogLine('error', event, msg, ctx),
};

async function flushRemoteLogs() {
  if (!LOG_ENDPOINT || remoteQueue.length === 0) return;
  while (remoteQueue.length) {
    const entries = remoteQueue.splice(0, 100);
    try {
      await fetch(LOG_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          app: 'sync',
          version: process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : 'local',
          device: process.env.GITHUB_ACTIONS ? 'github-actions' : `local-${os.hostname()}`,
          session: RUN_ID,
          ua: `node/${process.version} ${process.platform}`,
          entries,
        }),
      });
    } catch {
      // Logging must never break the sync
    }
  }
}

function validateEnv() {
  const missing = [];
  if (!DRIVE_FOLDER_ID) missing.push('VITE_GOOGLE_DRIVE_FOLDER_ID');
  if (!GOOGLE_API_KEY) missing.push('VITE_GOOGLE_API_KEY');
  if (!R2_ENDPOINT) missing.push('R2_ACCOUNT_ID (or R2_ENDPOINT)');
  if (!R2_ACCESS_KEY_ID) missing.push('R2_ACCESS_KEY_ID');
  if (!R2_SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY');
  if (!R2_BUCKET_NAME) missing.push('R2_BUCKET_NAME');
  if (!PUBLIC_CDN_URL) missing.push('VITE_LEGACY_CDN_URL');
  if (missing.length > 0) {
    console.error('\nMissing required environment variables in .env:\n  - ' + missing.join('\n  - '));
    console.error('\nSee README or instructions to add your Cloudflare R2 credentials to .env.\n');
    process.exit(1);
  }
}

// ============================================================================
// Minimal AWS Signature V4 S3 Client for Cloudflare R2
// ============================================================================
function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function r2Request(method, objectKey, { query = '', body = null, contentType = '', cacheControl = '' } = {}) {
  const encodedKey = objectKey
    .split('/')
    .filter(Boolean)
    .map(encodeRfc3986)
    .join('/');
  const pathPart = encodedKey ? `/${encodeRfc3986(R2_BUCKET_NAME)}/${encodedKey}` : `/${encodeRfc3986(R2_BUCKET_NAME)}`;
  const url = `${R2_ENDPOINT}${pathPart}${query ? `?${query}` : ''}`;
  const parsedUrl = new URL(url);

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';

  const payloadBuf = body === null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(body));
  const payloadHash = sha256Hex(payloadBuf);

  const headers = {
    host: parsedUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;
  if (cacheControl) headers['cache-control'] = cacheControl;
  if (body !== null) headers['content-length'] = String(payloadBuf.byteLength);

  const sortedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headers[k].trim()}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const sortedQuery = [...parsedUrl.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    method,
    parsedUrl.pathname,
    sortedQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${R2_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(url, {
    method,
    headers,
    body: body === null ? undefined : payloadBuf,
  });
}

async function ensureBucketCors() {
  const corsXml = `<?xml version="1.0" encoding="UTF-8"?>
<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <CORSRule>
    <AllowedOrigin>*</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <ExposeHeader>Content-Type</ExposeHeader>
    <MaxAgeSeconds>86400</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>`;
  try {
    const res = await r2Request('PUT', '', {
      query: 'cors=',
      body: corsXml,
      contentType: 'application/xml',
    });
    if (res.ok) {
      log.info('cors', '✓ Configured Cloudflare R2 CORS headers automatically.');
    } else {
      // Expected with an "Object Read & Write" token; CORS is configured once in the dashboard.
      log.info('cors', `Note: bucket CORS not changed (HTTP ${res.status}); using existing bucket CORS settings.`);
    }
  } catch (err) {
    log.info('cors', `Note: Skipping auto-CORS configuration: ${describeError(err)}`);
  }
}

async function r2HeadSize(objectKey) {
  return withRetry(`R2 HEAD ${objectKey}`, async () => {
    const res = await r2Request('HEAD', objectKey);
    if (res.status === 200) return Number(res.headers.get('content-length') || 0);
    if (res.status === 404) return null;
    throw new Error(`HTTP ${res.status}`);
  });
}

async function r2Put(objectKey, buffer, contentType, cacheControl = 'public, max-age=31536000, immutable') {
  return withRetry(`R2 PUT ${objectKey}`, async () => {
    const res = await r2Request('PUT', objectKey, {
      body: buffer,
      contentType,
      cacheControl,
    });
    if (res.ok) return;
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  });
}

/** Retries network errors (EPIPE, ECONNRESET, timeouts) and HTTP failures with backoff. */
async function withRetry(label, fn, attempts = 5) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const detail = describeError(err);
      if (attempt < attempts) {
        log.warn('retry', `${label} failed (attempt ${attempt}/${attempts}): ${detail}`, { label, attempt });
        await new Promise((r) => setTimeout(r, Math.min(30000, 1500 * 2 ** (attempt - 1))));
      }
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${describeError(lastErr)}`);
}

function describeError(err) {
  if (!err) return 'unknown error';
  const cause = err.cause ? ` (cause: ${err.cause.code || ''} ${err.cause.message || err.cause})` : '';
  return `${err.message || err}${cause}`;
}

// ============================================================================
// Google Drive Folder Crawler & Downloader
// ============================================================================
function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
}

async function listDriveFolder(folderId) {
  const q = `'${folderId}' in parents and (mimeType='application/vnd.google-apps.folder' or mimeType contains 'audio/' or mimeType contains 'image/') and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&key=${encodeURIComponent(GOOGLE_API_KEY)}&fields=${encodeURIComponent('files(id,name,mimeType,size)')}&pageSize=500&orderBy=name`;
  return withRetry(`Drive list ${folderId}`, async () => {
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const files = data.files || [];
      const audio = files
        // Skip playlists/metadata (.wax/.m3u/.cue...) and single-file .m4b books
        // (too large / non-faststart for iOS 9 offline storage; convert to MP3 chapters first)
        .filter((f) => f.mimeType.startsWith('audio/') &&
          !/\.(m3u8?|cue|pls|wax|asx|wvx|wpl|nfo|txt|sfv|m4b)$/i.test(f.name) &&
          !f.mimeType.includes('mpegurl') && !f.mimeType.includes('ms-wax'))
        .sort((a, b) => naturalCompare(a.name, b.name));
      const images = files.filter((f) => f.mimeType.startsWith('image/'));
      const folders = files
        .filter((f) => f.mimeType === 'application/vnd.google-apps.folder')
        .sort((a, b) => naturalCompare(a.name, b.name));
      return { audio, images, folders };
    }
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }, 4);
}

async function downloadDriveFile(fileId) {
  const candidates = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(GOOGLE_API_KEY)}&acknowledgeAbuse=true`,
  ];

  let lastErr = null;
  for (const url of candidates) {
    for (let retry = 0; retry < 3; retry++) {
      try {
        const res = await fetch(url, { redirect: 'follow' });
        const ct = res.headers.get('content-type') || '';
        if (res.ok && !ct.includes('text/html')) {
          const ab = await res.arrayBuffer();
          return Buffer.from(ab);
        }
        lastErr = new Error(`HTTP ${res.status} (${ct})`);
      } catch (err) {
        lastErr = err;
      }
      log.warn('drive_download_retry', `Drive download ${fileId} failed via ${new URL(url).host} (try ${retry + 1}/3): ${describeError(lastErr)}`, { fileId, host: new URL(url).host });
      await new Promise((r) => setTimeout(r, 1200 * (retry + 1)));
    }
  }
  throw new Error(`Could not download Drive file ${fileId}: ${describeError(lastErr)}`);
}

// ============================================================================
// Cover Thumbnail Downscaler (~15-25 KB JPEG for instant iOS 9 scrolling)
// ============================================================================
let hasSips = null;
let hasConvert = null;

function canRun(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function compressCoverThumbnail(imgBuf) {
  if (hasSips === null) hasSips = process.platform === 'darwin' && canRun('/usr/bin/sips', ['--version']);
  if (hasConvert === null) hasConvert = !hasSips && canRun('convert', ['-version']);

  if (!hasSips && !hasConvert) return { buf: imgBuf, mime: 'image/jpeg', ext: 'jpg' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-cover-'));
  const inFile = path.join(tmpDir, 'in.img');
  const outFile = path.join(tmpDir, 'out.jpg');
  try {
    fs.writeFileSync(inFile, imgBuf);
    if (hasSips) {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '68', '-Z', '320', inFile, '--out', outFile], { stdio: 'ignore' });
    } else if (hasConvert) {
      execFileSync('convert', [inFile, '-resize', '240x320>', '-quality', '70', outFile], { stdio: 'ignore' });
    }
    if (fs.existsSync(outFile)) {
      const outBuf = fs.readFileSync(outFile);
      if (outBuf.byteLength > 0 && outBuf.byteLength < imgBuf.byteLength) {
        return { buf: outBuf, mime: 'image/jpeg', ext: 'jpg' };
      }
    }
  } catch {
    // Fallback to raw image buffer
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  return { buf: imgBuf, mime: 'image/jpeg', ext: 'jpg' };
}

// ============================================================================
// Pure-JS MP3 Frame-Boundary Splitter for > 58 MB Single-File Audiobooks
// ============================================================================
export function splitLargeMp3Buffer(buf, targetPartBytes = TARGET_PART_BYTES) {
  // Skip ID3v2 tag header at start of file if present so part 2+ don't cut mid-tag
  let audioStart = 0;
  if (buf.length > 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const tagSize =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    audioStart = Math.min(buf.length, 10 + tagSize);
  }

  function findMp3FrameSync(nearOffset) {
    const limit = Math.min(buf.length - 4, nearOffset + 65536);
    for (let i = Math.max(audioStart, nearOffset); i < limit; i++) {
      // Valid MPEG audio sync word + non-reserved version/layer/bitrate
      if (
        buf[i] === 0xff &&
        (buf[i + 1] & 0xe0) === 0xe0 &&
        (buf[i + 1] & 0x18) !== 0x08 &&
        (buf[i + 1] & 0x06) !== 0x00 &&
        (buf[i + 2] & 0xf0) !== 0xf0 &&
        (buf[i + 2] & 0x0c) !== 0x0c
      ) {
        return i;
      }
    }
    return nearOffset;
  }

  const parts = [];
  let cursor = 0;
  while (cursor < buf.length) {
    if (buf.length - cursor <= MAX_IPAD_MP3_BYTES) {
      parts.push(buf.subarray(cursor));
      break;
    }
    const splitAt = findMp3FrameSync(cursor + targetPartBytes);
    if (splitAt <= cursor) {
      parts.push(buf.subarray(cursor));
      break;
    }
    parts.push(buf.subarray(cursor, splitAt));
    cursor = splitAt;
  }
  return parts;
}

function extForAudio(name, mime) {
  const m = String(name || '').match(/\.([a-z0-9]{2,4})$/i);
  if (m) return m[1].toLowerCase();
  if (mime && mime.includes('mp4')) return 'm4a';
  return 'mp3';
}

function guessAudioMime(name, mime) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.m4a') || lower.endsWith('.m4b') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (mime && mime.startsWith('audio/')) return mime;
  return 'audio/mpeg';
}

// ============================================================================
// Main Sync Pipeline
// ============================================================================
async function syncBookCover(coverFile) {
  if (!coverFile) return null;
  const key = `covers/${coverFile.id}.jpg`;
  const existingSize = await r2HeadSize(key);
  if (existingSize !== null && existingSize > 0) {
    return { url: `${PUBLIC_CDN_URL}/${key}`, size: existingSize };
  }
  const rawBuf = await downloadDriveFile(coverFile.id);
  const thumb = compressCoverThumbnail(rawBuf);
  await r2Put(key, thumb.buf, thumb.mime);
  return { url: `${PUBLIC_CDN_URL}/${key}`, size: thumb.buf.byteLength };
}

async function syncChapter(af, existingCatalogChaptersById) {
  const ext = extForAudio(af.name, af.mimeType);
  const mime = guessAudioMime(af.name, af.mimeType);
  const declaredSize = Number(af.size || 0);
  const isOversizedMp3 = ext === 'mp3' && declaredSize > MAX_IPAD_MP3_BYTES;

  // Fast skip if already recorded in previous catalog.json on R2
  if (existingCatalogChaptersById.has(af.id)) {
    return existingCatalogChaptersById.get(af.id);
  }

  if (!isOversizedMp3) {
    const key = `audio/${af.id}.${ext}`;
    const existingSize = await r2HeadSize(key);
    if (existingSize !== null && existingSize > 0) {
      const entry = [{
        id: af.id,
        sourceId: af.id,
        name: af.name,
        mime,
        size: existingSize,
        url: `${PUBLIC_CDN_URL}/${key}`,
      }];
      return entry;
    }

    const buf = await downloadDriveFile(af.id);
    // Double-check actual downloaded size for MP3 splitting
    if (ext === 'mp3' && buf.byteLength > MAX_IPAD_MP3_BYTES) {
      return await uploadSplitMp3Parts(af, buf, mime);
    }
    await r2Put(key, buf, mime);
    return [{
      id: af.id,
      sourceId: af.id,
      name: af.name,
      mime,
      size: buf.byteLength,
      url: `${PUBLIC_CDN_URL}/${key}`,
    }];
  }

  console.log(`  Splitting large single-file MP3 "${af.name}" (${(declaredSize / 1048576).toFixed(1)} MB) for iPad RAM safety...`);
  const fullBuf = await downloadDriveFile(af.id);
  return await uploadSplitMp3Parts(af, fullBuf, mime);
}

async function uploadSplitMp3Parts(af, fullBuf, mime) {
  const parts = splitLargeMp3Buffer(fullBuf);
  const baseName = af.name.replace(/\.mp3$/i, '');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const partId = `${af.id}_p${i + 1}`;
    const key = `audio/${partId}.mp3`;
    const partBuf = parts[i];
    const head = await r2HeadSize(key);
    if (head === null || head !== partBuf.byteLength) {
      await r2Put(key, partBuf, mime);
    }
    out.push({
      id: partId,
      sourceId: af.id,
      name: `${baseName} (Part ${i + 1} of ${parts.length})`,
      mime,
      size: partBuf.byteLength,
      url: `${PUBLIC_CDN_URL}/${key}`,
    });
  }
  return out;
}

export {
  PUBLIC_CDN_URL,
  MAX_IPAD_MP3_BYTES,
  r2HeadSize,
  r2Put,
  compressCoverThumbnail,
  publishCatalog,
  loadExistingCatalogMap,
  bookMatchKey,
};

function bookMatchKey(series, title) {
  return `${String(series || '').trim().toLowerCase()}::${String(title || '').trim().toLowerCase()}`;
}

async function loadExistingCatalogMap() {
  const map = new Map();
  const booksById = new Map();
  const localBooksByKey = new Map();
  try {
    const res = await fetch(`${PUBLIC_CDN_URL}/catalog.json?t=${Date.now()}`);
    if (!res.ok) return { map, booksById, localBooksByKey };
    const data = await res.json();
    for (const book of data.books || []) {
      booksById.set(book.id, book);
      if (String(book.id || '').startsWith('local_')) {
        localBooksByKey.set(bookMatchKey(book.series, book.title), book);
      }
      const bySource = new Map();
      for (const ch of book.chapters || []) {
        const src = ch.sourceId || ch.id.replace(/_p\d+$/, '');
        if (!bySource.has(src)) bySource.set(src, []);
        bySource.get(src).push(ch);
      }
      for (const [srcId, chList] of bySource.entries()) {
        map.set(srcId, chList);
      }
    }
  } catch (err) {
    log.info('existing_catalog', `No existing catalog.json (first run?): ${describeError(err)}`);
  }
  return { map, booksById, localBooksByKey };
}

async function publishCatalog(booksList) {
  const catalog = {
    version: 2,
    updatedAt: new Date().toISOString(),
    bookCount: booksList.length,
    books: booksList,
  };
  await r2Put(
    'catalog.json',
    Buffer.from(JSON.stringify(catalog)),
    'application/json; charset=utf-8',
    'public, max-age=60, s-maxage=120'
  );
}

async function main() {
  validateEnv();
  log.info('sync_start', '=== StorySprout Google Drive -> Cloudflare R2 Mirror ===', { remote: true, runId: RUN_ID });
  log.info('config', `Bucket: ${R2_BUCKET_NAME} | Public CDN: ${PUBLIC_CDN_URL}`);

  await ensureBucketCors();
  const { map: existingMap, booksById: existingBooksById, localBooksByKey } = await loadExistingCatalogMap();
  if (existingMap.size > 0) {
    log.info('existing_catalog', `Found existing R2 catalog with ${existingMap.size} already-synced audio tracks (will skip existing).`);
  }

  log.info('scan', 'Scanning Google Drive folders...');
  const root = await listDriveFolder(DRIVE_FOLDER_ID);
  const rawBooks = [];

  for (const item of root.folders) {
    const contents = await listDriveFolder(item.id);
    if (contents.audio.length > 0) {
      rawBooks.push({
        id: item.id,
        title: item.name,
        series: null,
        coverFile: contents.images[0] || null,
        audioFiles: contents.audio,
      });
    } else if (contents.folders.length > 0) {
      const seriesCover = contents.images[0] || null;
      for (const sub of contents.folders) {
        const subContents = await listDriveFolder(sub.id);
        if (subContents.audio.length > 0) {
          rawBooks.push({
            id: sub.id,
            title: sub.name,
            series: item.name,
            coverFile: subContents.images[0] || seriesCover,
            audioFiles: subContents.audio,
          });
        }
      }
    }
  }

  log.info('books_discovered', `Discovered ${rawBooks.length} books in Google Drive.`);
  const syncedBooks = [];

  for (let bIdx = 0; bIdx < rawBooks.length; bIdx++) {
    const rb = rawBooks[bIdx];
    const priorLocal = localBooksByKey.get(bookMatchKey(rb.series, rb.title)) || null;
    log.info('book_start', `[${bIdx + 1}/${rawBooks.length}] Syncing "${rb.title}" (${rb.audioFiles.length} file(s))...`);

    let coverInfo = null;
    if (priorLocal && priorLocal.cover) {
      coverInfo = { url: priorLocal.cover, size: priorLocal.coverSize || 0 };
    } else if (rb.coverFile) {
      try {
        coverInfo = await syncBookCover(rb.coverFile);
      } catch (err) {
        log.warn('cover_failed', `Cover sync failed for "${rb.title}": ${describeError(err)}`, { book: rb.title, coverId: rb.coverFile.id });
      }
    }

    try {
      const chapterResults = new Array(rb.audioFiles.length);
      let nextIdx = 0;
      const concurrency = Math.min(3, rb.audioFiles.length);
      async function worker() {
        while (true) {
          const cIdx = nextIdx++;
          if (cIdx >= rb.audioFiles.length) return;
          const af = rb.audioFiles[cIdx];
          try {
            // If this book was pre-uploaded directly from Mac to R2, reuse its R2 audio objects & chapter IDs
            if (priorLocal && Array.isArray(priorLocal.chapters)) {
              const matched = priorLocal.chapters.filter(
                (ch) => ch.sourceName === af.name && (!af.size || !ch.sourceSize || Number(af.size) === Number(ch.sourceSize))
              );
              if (matched.length > 0) {
                chapterResults[cIdx] = matched.map((ch) => ({ ...ch, sourceId: af.id }));
                continue;
              }
            }
            chapterResults[cIdx] = await syncChapter(af, existingMap);
          } catch (err) {
            err.message = `chapter "${af.name}" (${af.id}): ${err.message}`;
            throw err;
          }
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      const finalChapters = chapterResults.flat();

      syncedBooks.push({
        id: rb.id,
        title: rb.title,
        series: rb.series,
        coverId: rb.coverFile ? rb.coverFile.id : null,
        coverSize: coverInfo ? coverInfo.size : 0,
        cover: coverInfo ? coverInfo.url : null,
        chapters: finalChapters,
      });
      runStats.books++;
    } catch (err) {
      // One bad book must not abort the whole library sync. Keep the last good
      // version of this book (if it was synced before) so the iPad keeps working.
      runStats.failedBooks.push(rb.title);
      log.error('book_failed', `Book "${rb.title}" failed: ${describeError(err)}`, { book: rb.title, bookId: rb.id, stack: err.stack });
      const previous = existingBooksById.get(rb.id);
      if (previous) {
        syncedBooks.push(previous);
        log.warn('book_kept_previous', `Kept previously synced version of "${rb.title}".`, { book: rb.title });
      }
    }

    // Checkpoint every 3 newly-added books during initial backfill so progress is never lost
    if (existingBooksById.size < rawBooks.length && syncedBooks.length > existingBooksById.size && (bIdx + 1) % 3 === 0) {
      await publishCatalog(syncedBooks);
      await flushRemoteLogs();
    }
  }

  // Preserve any direct local-to-R2 books that haven't been dragged into Google Drive yet
  const syncedKeys = new Set(syncedBooks.map((b) => bookMatchKey(b.series, b.title)));
  let preservedLocal = 0;
  for (const [k, lb] of localBooksByKey.entries()) {
    if (!syncedKeys.has(k)) {
      syncedBooks.push(lb);
      preservedLocal++;
    }
  }
  if (preservedLocal > 0) {
    syncedBooks.sort((a, b) => {
      const sa = a.series || a.title;
      const sb = b.series || b.title;
      const cmp = naturalCompare(sa, sb);
      return cmp !== 0 ? cmp : naturalCompare(a.title, b.title);
    });
    log.info('preserved_local_books', `Preserved ${preservedLocal} direct-uploaded book(s) not yet in Google Drive.`);
  }

  await publishCatalog(syncedBooks);
  const summary = `Published ${syncedBooks.length} books to ${PUBLIC_CDN_URL}/catalog.json` +
    (runStats.failedBooks.length ? ` — ${runStats.failedBooks.length} failed: ${runStats.failedBooks.join(', ')}` : '');
  log[runStats.failedBooks.length ? 'warn' : 'info']('sync_complete', `\n✓ Sync complete! ${summary}`, {
    remote: true,
    books: syncedBooks.length,
    failedBooks: runStats.failedBooks,
    warnings: runStats.warnings,
    errors: runStats.errors,
    logFile: LOG_FILE,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .catch((err) => {
      log.error('sync_failed', `Sync failed: ${describeError(err)}`, { stack: err && err.stack });
      process.exitCode = 1;
    })
    .finally(async () => {
      await flushRemoteLogs();
      console.log(`Full log: ${LOG_FILE}`);
    });
}
