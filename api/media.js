export const config = {
  runtime: 'edge',
};

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Content-Type',
      },
    });
  }

  const reqUrl = new URL(req.url);
  const id = reqUrl.searchParams.get('id') || '';
  if (!/^[a-zA-Z0-9_-]{10,80}$/.test(id)) {
    return new Response('Invalid file id', { status: 400 });
  }

  const upstreamUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  const reqHeaders = new Headers();
  const range = req.headers.get('range');
  if (range) {
    reqHeaders.set('Range', range);
  }

  const upstream = await fetch(upstreamUrl, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: reqHeaders,
    redirect: 'follow',
  });

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  if (contentType.includes('text/html') && upstream.status === 200) {
    return new Response('Upstream returned HTML instead of media', {
      status: 502,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  }

  const resHeaders = new Headers();
  resHeaders.set('Access-Control-Allow-Origin', '*');
  resHeaders.set('Content-Type', contentType);
  resHeaders.set('Accept-Ranges', 'bytes');
  resHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=604800');

  const contentLength = upstream.headers.get('content-length');
  if (contentLength) resHeaders.set('Content-Length', contentLength);

  const contentRange = upstream.headers.get('content-range');
  if (contentRange) resHeaders.set('Content-Range', contentRange);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: resHeaders,
  });
}
