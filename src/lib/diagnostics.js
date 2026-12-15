const logBuffer = [];
const MAX_LOGS = 50;

const LOG_ENDPOINT = import.meta.env.VITE_LOG_ENDPOINT || 'https://storysprout-logs.storysprout.workers.dev/log';
const IS_TEST = import.meta.env.MODE === 'test';
const APP_VERSION = 'web-2026.12.14';

function randomId(len = 8) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function safeGetStorage(key) {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      return localStorage.getItem(key);
    }
  } catch {
    // Private browsing or mocked storage
  }
  return null;
}

function safeSetStorage(key, val) {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(key, val);
    }
  } catch {
    // Ignore quota / security errors
  }
}

function getDeviceId() {
  let id = safeGetStorage('ss_device_id');
  if (!id) {
    id = `web-${randomId(8)}`;
    safeSetStorage('ss_device_id', id);
  }
  return id;
}

const sessionId = randomId(10);
const remoteQueue = [];
let flushTimer = null;

function scrubSecrets(str) {
  return String(str || '').replace(/([?&](key|k|token|access_token)=)[^&\s]*/gi, '$1***');
}

function formatArg(arg) {
  if (arg instanceof Error) {
    return `${arg.name}: ${arg.message}${arg.stack ? '\n' + arg.stack : ''}`;
  }
  if (typeof arg === 'object' && arg !== null) {
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }
  return String(arg);
}

function enqueueRemote(level, event, message, extra = {}) {
  if (IS_TEST || !LOG_ENDPOINT || typeof fetch !== 'function') return;
  remoteQueue.push({
    ts: new Date().toISOString(),
    level,
    event,
    msg: scrubSecrets(message).slice(0, 1800),
    stack: extra.stack ? scrubSecrets(extra.stack).slice(0, 3500) : undefined,
    url: typeof location !== 'undefined' ? scrubSecrets(location.pathname + location.hash) : undefined,
    ctx: Object.keys(extra).length ? scrubSecrets(JSON.stringify(extra)).slice(0, 3000) : undefined,
  });
  if (remoteQueue.length > 100) remoteQueue.shift();

  if (!flushTimer) {
    flushTimer = setTimeout(flushRemoteLogs, 2000);
  }
}

export async function flushRemoteLogs() {
  flushTimer = null;
  if (IS_TEST || !LOG_ENDPOINT || remoteQueue.length === 0) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const batch = remoteQueue.splice(0, 50);
  try {
    await fetch(LOG_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      keepalive: true,
      body: JSON.stringify({
        app: 'web',
        version: APP_VERSION,
        device: getDeviceId(),
        session: sessionId,
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        entries: batch,
      }),
    });
  } catch {
    // Put back up to 50 entries on transient offline failure
    remoteQueue.unshift(...batch.slice(-25));
  }
}

function pushBuffer(type, event, message, extra = {}) {
  const ts = new Date().toISOString();
  logBuffer.push({
    type,
    event,
    timestamp: ts,
    message: scrubSecrets(message),
  });
  if (logBuffer.length > MAX_LOGS) logBuffer.shift();
  enqueueRemote(type === 'ERROR' ? 'error' : 'warn', event, message, extra);
}

const originalError = console.error;
const originalWarn = console.warn;

console.error = (...args) => {
  const errArg = args.find((a) => a instanceof Error);
  const message = args.map(formatArg).join(' ');
  pushBuffer('ERROR', 'console_error', message, errArg?.stack ? { stack: errArg.stack } : {});
  originalError.apply(console, args);
};

console.warn = (...args) => {
  const message = args.map(formatArg).join(' ');
  pushBuffer('WARN', 'console_warn', message);
  originalWarn.apply(console, args);
};

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', (ev) => {
    const msg = ev?.message || 'Uncaught window error';
    pushBuffer('ERROR', 'window_error', msg, {
      source: ev?.filename,
      line: ev?.lineno,
      col: ev?.colno,
      stack: ev?.error?.stack,
    });
  });

  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev?.reason;
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : formatArg(reason);
    pushBuffer('ERROR', 'unhandled_rejection', msg, {
      stack: reason?.stack,
    });
  });
}

export const getConsoleLogs = () => logBuffer;

const DEVELOPER_EMAIL = import.meta.env.VITE_DEVELOPER_EMAIL || 'ankitp1@gmail.com';

function estimateLocalStorageSize() {
  try {
    return JSON.stringify(localStorage).length;
  } catch {
    return 0;
  }
}

export const generateDiagnosticReport = (state, userDescription = '') => {
  const systemInfo = [
    `StorySprout Diagnostic Report - ${new Date().toISOString()}`,
    `========================================`,
    `Device ID: ${getDeviceId()} (Session: ${sessionId})`,
    `User Agent: ${navigator.userAgent}`,
    `OS / Platform: ${navigator.platform || 'Unknown'}`,
    `Online Status: ${navigator.onLine ? 'ONLINE' : 'OFFLINE'}`,
    `Screen Size: ${window.innerWidth}x${window.innerHeight}`,
    `Local Storage Size: ~${estimateLocalStorageSize()} bytes`,
  ].join('\n');

  let appStateInfo = 'No store state provided.';
  if (state) {
    appStateInfo = [
      `Application State:`,
      `- Profiles Count: ${state.profiles?.length || 0}`,
      `- Active Profile ID: ${state.activeProfileId || 'None'}`,
      `- Total Books Synced: ${state.books?.length || 0}`,
      `- Downloaded Books Count: ${Object.values(state.downloadedBooks || {}).filter(Boolean).length}`,
      `- Dark Mode Active: ${state.isDarkMode ? 'YES' : 'NO'}`,
      `- Session Limits Active: ${Object.keys(state.sessionLimits || {}).length} profiles configured`,
    ].join('\n');
  }

  const userComments = userDescription
    ? `User Issue Description:\n------------------------\n${userDescription}\n`
    : '';

  const logs = logBuffer.length > 0
    ? `Recent Console Warnings/Errors (Last ${logBuffer.length}):\n------------------------\n` +
      logBuffer.map((l) => `[${l.timestamp}] [${l.type}] ${l.message}`).join('\n')
    : 'No console warnings or errors captured.';

  return [
    systemInfo,
    '',
    appStateInfo,
    '',
    userComments,
    '',
    logs,
  ].join('\n');
};

export const triggerDeveloperEmail = (state, userDescription = '') => {
  flushRemoteLogs();
  const report = generateDiagnosticReport(state, userDescription);
  const subject = encodeURIComponent('[StorySprout Support] Bug Report & Diagnostics');
  const body = encodeURIComponent(report);
  window.location.href = `mailto:${DEVELOPER_EMAIL}?subject=${subject}&body=${body}`;
};
