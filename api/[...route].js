const blockedRequestHeaders = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);
const blockedResponseHeaders = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

export const config = {
  api: {
    bodyParser: false,
  },
};

export async function proxyRequest(
  request,
  response,
  { renderApiUrl = process.env.RENDER_API_URL, fetchImpl = fetch } = {},
) {
  let renderOrigin;
  try {
    const renderUrl = new URL(renderApiUrl);
    if (renderUrl.protocol !== 'https:') throw new Error('Render URL must use HTTPS.');
    renderOrigin = renderUrl.origin;
  } catch {
    response.statusCode = 503;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.end(JSON.stringify({ error: 'The Render API URL is not configured.' }));
    return;
  }

  const incomingUrl = new URL(request.url || '/', 'https://vercel.invalid');
  if (!incomingUrl.pathname.startsWith('/api/')) {
    response.statusCode = 404;
    response.end();
    return;
  }

  const upstreamUrl = new URL(
    `${incomingUrl.pathname}${incomingUrl.search}`,
    renderOrigin,
  );
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers || {})) {
    if (blockedRequestHeaders.has(name.toLowerCase()) || value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
  }

  const method = String(request.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method,
      headers,
      ...(hasBody ? { body: request, duplex: 'half' } : {}),
      redirect: 'manual',
    });

    response.statusCode = upstream.status;
    for (const [name, value] of upstream.headers) {
      const normalizedName = name.toLowerCase();
      if (blockedResponseHeaders.has(normalizedName) || normalizedName === 'set-cookie') continue;
      response.setHeader(name, value);
    }
    const cookies = upstream.headers.getSetCookie?.() || [];
    if (cookies.length) response.setHeader('Set-Cookie', cookies);
    response.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    console.error('Render API proxy failed:', error.message);
    if (response.headersSent) {
      response.end();
      return;
    }
    response.statusCode = 502;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.end(JSON.stringify({ error: 'The Render API is unavailable.' }));
  }
}

export default async function handler(request, response) {
  await proxyRequest(request, response);
}
