/**
 * StorySprout log collector (Cloudflare Worker + D1).
 *
 *   POST /log        Batched client logs. Body is JSON sent as text/plain so
 *                    iOS 9 Safari makes a "simple" CORS request (no preflight).
 *   GET  /logs       Read logs (requires ?key=<LOG_ADMIN_KEY>). Filters:
 *                    level, app, device, event, q (text search), since, limit.
 *   GET  /health     Liveness check.
 *   cron (daily)     Deletes rows older than RETENTION_DAYS.
 */

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ENTRIES = 100;
const RETENTION_DAYS = 60;
const APPS = new Set(['legacy', 'web', 'sync']);
const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

function clip(v, n) {
  if (v === undefined || v === null) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

async function handleIngest(request, env) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return json({ error: 'payload too large' }, 413);

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: 'payload too large' }, 413);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'invalid json' }, 400);
  }

  const app = APPS.has(body.app) ? body.app : 'unknown';
  const entries = Array.isArray(body.entries) ? body.entries.slice(0, MAX_ENTRIES) : [];
  if (entries.length === 0) return json({ stored: 0 });

  const ua = clip(body.ua || request.headers.get('user-agent'), 400);
  const country = (request.cf && request.cf.country) || null;

  const stmt = env.DB.prepare(
    `INSERT INTO logs (ts, app, version, device_id, session_id, level, event, message, stack, url, ua, ip_country, ctx)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
  );

  const batch = entries.map((e) =>
    stmt.bind(
      clip(e.ts, 40),
      app,
      clip(body.version, 60),
      clip(body.device, 64),
      clip(body.session, 64),
      LEVELS.has(e.level) ? e.level : 'info',
      clip(e.event, 80),
      clip(e.msg, 2000),
      clip(e.stack, 4000),
      clip(e.url, 500),
      ua,
      country,
      clip(e.ctx, 4000)
    )
  );

  await env.DB.batch(batch);
  console.log(JSON.stringify({ msg: 'logs stored', app, count: batch.length, device: body.device }));
  return json({ stored: batch.length });
}

async function handleQuery(url, env) {
  const key = url.searchParams.get('key');
  if (!env.LOG_ADMIN_KEY || key !== env.LOG_ADMIN_KEY) return json({ error: 'unauthorized' }, 401);

  const where = [];
  const args = [];
  const add = (sql, val) => { args.push(val); where.push(sql.replace('?', `?${args.length}`)); };

  const level = url.searchParams.get('level');
  if (level === 'problems') where.push(`level IN ('warn','error')`);
  else if (level) add('level = ?', level);
  if (url.searchParams.get('app')) add('app = ?', url.searchParams.get('app'));
  if (url.searchParams.get('device')) add('device_id = ?', url.searchParams.get('device'));
  if (url.searchParams.get('event')) add('event = ?', url.searchParams.get('event'));
  if (url.searchParams.get('since')) add('received_at >= ?', url.searchParams.get('since'));
  if (url.searchParams.get('q')) {
    args.push(`%${url.searchParams.get('q')}%`);
    where.push(`(message LIKE ?${args.length} OR ctx LIKE ?${args.length})`);
  }
  const sqlWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 200), 1), 1000);
  const { results } = await env.DB.prepare(
    `SELECT id, received_at, ts, app, version, device_id, session_id, level, event, message, stack, url, ua, ip_country, ctx
     FROM logs ${sqlWhere} ORDER BY id DESC LIMIT ${limit}`
  ).bind(...args).all();

  return json({ count: results.length, logs: results });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    try {
      if (request.method === 'POST' && (url.pathname === '/log' || url.pathname === '/v1/log')) {
        return await handleIngest(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/logs') return await handleQuery(url, env);
      if (url.pathname === '/health' || url.pathname === '/') return json({ ok: true, service: 'storysprout-logs' });
      return json({ error: 'not found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({ msg: 'log worker failure', error: String(err && err.stack || err) }));
      return json({ error: 'internal error' }, 500);
    }
  },

  async scheduled(_event, env) {
    const res = await env.DB.prepare(
      `DELETE FROM logs WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)`
    ).bind(`-${RETENTION_DAYS} days`).run();
    console.log(JSON.stringify({ msg: 'log retention cleanup', deleted: res.meta && res.meta.changes }));
  },
};
