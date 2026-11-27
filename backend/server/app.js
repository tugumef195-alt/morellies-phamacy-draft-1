import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncStore, PaymentOrderExistsError } from './sync-store.js';

const BACKEND_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(BACKEND_DIR);
const DATA_DIR = path.join(ROOT, '.data');
const STORE_FILE = path.join(DATA_DIR, 'pesapal-orders.json');

function loadEnvFile() {
  const envFile = path.join(ROOT, '.env');
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MODE = process.env.PESAPAL_MODE || 'live';
const CURRENCY = (process.env.PESAPAL_CURRENCY || 'UGX').toUpperCase();
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.MORELLIES_SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.MORELLIES_SUPABASE_SERVICE_ROLE_KEY || '';
const supabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
const syncStore = supabaseConfigured
  ? createSyncStore({ url: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY })
  : null;
const API_BASE =
  MODE === 'live' ? 'https://pay.pesapal.com/v3' : 'https://cybqa.pesapal.com/pesapalv3';
const PUBLIC_URL = process.env.PESAPAL_PUBLIC_URL || '';
const APP_ORIGIN = process.env.APP_ORIGIN || '';
const CONSUMER_KEY = process.env.PESAPAL_CONSUMER_KEY || '';
const CONSUMER_SECRET = process.env.PESAPAL_CONSUMER_SECRET || '';
const configured = Boolean(CONSUMER_KEY && CONSUMER_SECRET && CURRENCY) &&
  (process.env.NODE_ENV !== 'production' || supabaseConfigured);
const AUTH_COOKIE_MAX_AGE = 8 * 60 * 60;
const finalStatuses = new Set(['completed', 'failed', 'reversed']);
let accessToken = '';
let accessTokenExpiresAt = 0;
let store = { orders: {}, ipnIds: {} };
let saveQueue = Promise.resolve();
const requestCounts = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(data));
}

function authCookieHeaders(accessToken = '', refreshToken = '') {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const maxAge = accessToken ? AUTH_COOKIE_MAX_AGE : 0;
  return [
    `mc_access=${encodeURIComponent(accessToken)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`,
    `mc_refresh=${encodeURIComponent(refreshToken)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  ];
}

function readAuthCookies(request) {
  const cookies = Object.fromEntries(
    String(request.headers.cookie || '')
      .split(';')
      .map((part) => part.trim().split(/=(.*)/s).slice(0, 2))
      .filter(([name, value]) => name && value !== undefined)
      .map(([name, value]) => [name, decodeURIComponent(value)]),
  );
  return { accessToken: cookies.mc_access || '', refreshToken: cookies.mc_refresh || '' };
}

async function supabaseAuthRequest(endpoint, { method = 'GET', body, token } = {}) {
  if (!supabaseConfigured) throw new HttpError(503, 'Supabase authentication is not configured.');
  const response = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/auth/v1/${endpoint}`, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${token || SUPABASE_SERVICE_ROLE_KEY}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let payload = {};
  try {
    if (text) payload = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Supabase Auth returned an unreadable response.');
  }
  if (!response.ok) {
    const status = response.status === 401 ? 401 : response.status === 403 ? 403 : 400;
    throw new HttpError(status, payload.msg || payload.message || payload.error_description || 'Supabase Auth request failed.');
  }
  return payload;
}

function validateAuthInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'Invalid account request.');
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!name || name.length > 80) throw new HttpError(400, 'Enter a valid name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !email.endsWith('@gmail.com'))
    throw new HttpError(400, 'Use a Gmail address ending in @gmail.com.');
  if (password.length < 12 || password.length > 128)
    throw new HttpError(400, 'Use a password with 12-128 characters.');
  return { name, email, password };
}

function validateAccountUpdate(body, requirePassword = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'Invalid account request.');
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!name || name.length > 80) throw new HttpError(400, 'Enter a valid name.');
  if (!/^[^\s@]+@gmail\.com$/i.test(email))
    throw new HttpError(400, 'Use a Gmail address ending in @gmail.com.');
  if (requirePassword && !password) throw new HttpError(400, 'Enter a new password.');
  if (password && (password.length < 12 || password.length > 128))
    throw new HttpError(400, 'Use a password with 12-128 characters.');
  return { name, email, password };
}

async function createSupabaseAuthUser({ name, email, password }) {
  const result = await supabaseAuthRequest('admin/users', {
    method: 'POST',
    body: {
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: name },
    },
  });
  if (!result.id) throw new HttpError(502, 'Supabase did not return the new user ID.');
  return result.id;
}

async function deleteSupabaseAuthUser(authUserId) {
  try {
    await supabaseAuthRequest(`admin/users/${encodeURIComponent(authUserId)}`, {
      method: 'DELETE',
    });
  } catch (error) {
    console.error('Could not remove unlinked Supabase Auth user:', error.message);
  }
}

async function authenticateRequest(request, response) {
  if (!syncStore || !supabaseConfigured)
    throw new HttpError(503, 'Supabase authentication is not configured.');
  const cookies = readAuthCookies(request);
  if (!cookies.accessToken) throw new HttpError(401, 'Sign in to continue.');
  let accessToken = cookies.accessToken;
  let refreshToken = cookies.refreshToken;
  let authUser;
  try {
    authUser = await supabaseAuthRequest('user', { token: accessToken });
  } catch (error) {
    if (error.status !== 401 || !refreshToken) throw error;
    const refreshed = await supabaseAuthRequest('token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: refreshToken },
    });
    accessToken = refreshed.access_token || '';
    refreshToken = refreshed.refresh_token || refreshToken;
    authUser = refreshed.user;
    if (!accessToken || !authUser?.id)
      throw new HttpError(401, 'Your session expired. Sign in again.');
    response.setHeader('Set-Cookie', authCookieHeaders(accessToken, refreshToken));
  }
  if (!authUser?.id) throw new HttpError(401, 'Your session is invalid. Sign in again.');
  const membership = await syncStore.getMembership(authUser.id);
  if (!membership || membership.status !== 'active')
    throw new HttpError(403, 'This account is inactive or is not linked to a pharmacy.');
  return { authUser, membership };
}

function normalizeUgandaPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('256')) digits = digits.slice(3);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[37]\d{8}$/.test(digits)) {
    throw new HttpError(400, 'Enter a valid Uganda mobile number.');
  }
  return `+256${digits}`;
}

function validatePaymentRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'Invalid payment request.');

  const merchantReference = String(body.merchantReference || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,50}$/.test(merchantReference))
    throw new HttpError(400, 'Invalid transaction reference.');
  const amount = Number(body.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new HttpError(400, 'Payment amount must be a positive whole number.');
  const currency = String(body.currency || '').toUpperCase();
  if (currency !== CURRENCY)
    throw new HttpError(400, `The configured Pesapal currency is ${CURRENCY}.`);
  const method = String(body.method || '');
  if (!['mobile', 'card', 'bank'].includes(method))
    throw new HttpError(400, 'Unsupported Pesapal payment method.');

  const phoneNumber = body.phoneNumber ? normalizeUgandaPhone(body.phoneNumber) : '';
  const email = String(body.email || '').trim().slice(0, 254);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new HttpError(400, 'Enter a valid customer email address.');
  if (method === 'mobile' && !phoneNumber)
    throw new HttpError(400, 'A mobile number is required for mobile-money payments.');
  if (!phoneNumber && !email)
    throw new HttpError(400, 'Enter a customer mobile number or email address.');

  return {
    merchantReference,
    amount,
    currency,
    method,
    phoneNumber,
    email,
  };
}

function resolvePesapalStatus(order, result) {
  const returnedReference = String(result.merchant_reference || '');
  const returnedCurrency = String(result.currency || '').toUpperCase();
  const returnedAmount = Number(result.amount);
  if (
    returnedReference !== order.merchantReference ||
    returnedCurrency !== order.currency ||
    !Number.isFinite(returnedAmount) ||
    Math.round(returnedAmount * 100) !== Math.round(order.amount * 100)
  ) {
    return { status: 'failed', error: 'Payment verification did not match this order.' };
  }

  const statusCode = Number(result.status_code);
  if (statusCode === 1) {
    return {
      status: 'completed',
      confirmationCode: String(result.confirmation_code || ''),
      paymentMethod: String(result.payment_method || ''),
      paymentAccount: String(result.payment_account || ''),
    };
  }
  if (statusCode === 2 || statusCode === 0)
    return { status: 'failed', error: 'Pesapal reports that the payment was not completed.' };
  if (statusCode === 3)
    return { status: 'reversed', error: 'Pesapal reports that the payment was reversed.' };
  return { status: 'pending' };
}

async function loadStore() {
  try {
    const saved = JSON.parse(await readFile(STORE_FILE, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved))
      throw new Error('Invalid PesaPal order store.');
    store = {
      orders: saved.orders && typeof saved.orders === 'object' ? saved.orders : {},
      ipnIds: saved.ipnIds && typeof saved.ipnIds === 'object' ? saved.ipnIds : {},
    };
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}

function persistStore() {
  const snapshot = JSON.stringify(store, null, 2);
  const operation = saveQueue.then(
    async () => {
      await mkdir(DATA_DIR, { recursive: true });
      const temporaryFile = `${STORE_FILE}.${process.pid}.tmp`;
      await writeFile(temporaryFile, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporaryFile, STORE_FILE);
    },
    async () => {
      await mkdir(DATA_DIR, { recursive: true });
      const temporaryFile = `${STORE_FILE}.${process.pid}.tmp`;
      await writeFile(temporaryFile, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporaryFile, STORE_FILE);
    },
  );
  saveQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

async function parseJsonBody(request, maxBytes = 16_384) {
  let data = '';
  for await (const chunk of request) {
    data += chunk;
    if (Buffer.byteLength(data) > maxBytes) throw new HttpError(413, 'Request is too large.');
  }
  try {
    return JSON.parse(data || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON request.');
  }
}

function enforceSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) {
    if (process.env.NODE_ENV === 'production' && request.method !== 'GET')
      throw new HttpError(403, 'A valid application origin is required.');
    return;
  }
  const forwardedHost = request.headers['x-forwarded-host'];
  const host =
    (typeof forwardedHost === 'string' ? forwardedHost.split(',')[0].trim() : '') ||
    request.headers.host;
  const forwardedProtocol = request.headers['x-forwarded-proto'];
  const protocol =
    (typeof forwardedProtocol === 'string' ? forwardedProtocol.split(',')[0].trim() : '') ||
    (process.env.NODE_ENV === 'production' ? 'https' : 'http');
  const expectedOrigin = APP_ORIGIN ? new URL(APP_ORIGIN).origin : `${protocol}://${host}`;
  if (origin !== expectedOrigin) throw new HttpError(403, 'Request origin is not allowed.');
}

function enforceRateLimit(request) {
  const forwardedFor = request.headers['x-forwarded-for'];
  const clientIp =
    (typeof forwardedFor === 'string' ? forwardedFor.split(',')[0].trim() : '') ||
    request.socket.remoteAddress ||
    'unknown';
  const now = Date.now();
  const recent = (requestCounts.get(clientIp) || []).filter((time) => now - time < 60_000);
  if (recent.length >= 10) throw new HttpError(429, 'Too many payment attempts. Try again shortly.');
  recent.push(now);
  requestCounts.set(clientIp, recent);
}

async function readPesapalJson(response) {
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Pesapal returned an unreadable response.');
  }
  if (!response.ok || (data.error && Object.keys(data.error).length)) {
    const details = data.error?.message || data.message || `HTTP ${response.status}`;
    throw new Error(`Pesapal request failed: ${details}`);
  }
  return data;
}

async function requestAccessToken() {
  if (!configured)
    throw new HttpError(503, 'Pesapal is not configured. Set its credentials in the server .env file.');
  if (accessToken && accessTokenExpiresAt > Date.now() + 15_000) return accessToken;

  const response = await fetch(`${API_BASE}/api/Auth/RequestToken`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consumer_key: CONSUMER_KEY,
      consumer_secret: CONSUMER_SECRET,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await readPesapalJson(response);
  if (!payload.token) throw new Error('Pesapal did not return an access token.');
  accessToken = payload.token;
  const expiry = Date.parse(payload.expiryDate);
  accessTokenExpiresAt = Number.isFinite(expiry) ? expiry : Date.now() + 4 * 60_000;
  return accessToken;
}

async function pesapalRequest(endpoint, { method = 'GET', body } = {}) {
  const token = await requestAccessToken();
  const response = await fetch(`${API_BASE}/api/${endpoint}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  return readPesapalJson(response);
}

function publicUrl(pathname) {
  if (!PUBLIC_URL) throw new HttpError(503, 'Set PESAPAL_PUBLIC_URL to your public HTTPS address.');
  let base;
  try {
    base = new URL(PUBLIC_URL);
  } catch {
    throw new HttpError(500, 'PESAPAL_PUBLIC_URL must be a valid URL.');
  }
  if (base.protocol !== 'https:')
    throw new HttpError(400, 'PESAPAL_PUBLIC_URL must use HTTPS for Pesapal callbacks.');
  return new URL(pathname, `${base.origin}/`).toString();
}

async function getIpnId() {
  const configuredId = process.env.PESAPAL_IPN_ID;
  if (configuredId) return configuredId;
  const key = `${MODE}:${publicUrl('/api/pesapal/ipn')}`;
  if (syncStore) {
    const savedId = await syncStore.getIpnId(key);
    if (savedId) return savedId;
  } else if (store.ipnIds[key]) {
    return store.ipnIds[key];
  }
  const response = await pesapalRequest('URLSetup/RegisterIPN', {
    method: 'POST',
    body: {
      url: publicUrl('/api/pesapal/ipn'),
      ipn_notification_type: 'GET',
    },
  });
  if (!response.ipn_id) throw new Error('Pesapal did not return an IPN registration ID.');
  if (syncStore) await syncStore.saveIpnId(key, response.ipn_id);
  else {
    store.ipnIds[key] = response.ipn_id;
    await persistStore();
  }
  return response.ipn_id;
}

function permittedPesapalRedirect(value) {
  let redirect;
  try {
    redirect = new URL(value);
  } catch {
    return false;
  }
  const allowedHost =
    MODE === 'live' ? 'pay.pesapal.com' : 'cybqa.pesapal.com';
  return redirect.protocol === 'https:' && redirect.hostname === allowedHost;
}

function safeOrder(order) {
  return {
    id: order.merchantReference,
    status: order.status,
    amount: order.amount,
    currency: order.currency,
    method: order.method,
    orderTrackingId: order.orderTrackingId || '',
    confirmationCode: order.confirmationCode || '',
    paymentMethod: order.paymentMethod || '',
    paymentAccount: order.paymentAccount || '',
    error: order.error || '',
  };
}

async function createPaymentOrder(body, membership) {
  if (!configured)
    throw new HttpError(503, 'Pesapal is not configured. Set its credentials in the server .env file.');
  const input = validatePaymentRequest(body);
  if (syncStore) {
    if (await syncStore.getPaymentOrder(input.merchantReference, membership.businessId))
      throw new HttpError(409, 'This transaction reference has already been used.');
  } else if (store.orders[input.merchantReference]) {
    throw new HttpError(409, 'This transaction reference has already been used.');
  }

  const order = {
    merchantReference: input.merchantReference,
    amount: input.amount,
    currency: input.currency,
    method: input.method,
    mode: MODE,
    businessId: membership.businessId,
    createdBy: membership.id,
    status: 'initiating',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (syncStore) {
    try {
      await syncStore.createPaymentOrder(order, membership.businessId);
    } catch (error) {
      if (error instanceof PaymentOrderExistsError)
        throw new HttpError(409, 'This transaction reference has already been used.');
      throw error;
    }
  } else {
    store.orders[order.merchantReference] = order;
    await persistStore();
  }

  try {
    const ipnId = await getIpnId();
    const address = {
      country_code: 'UG',
      ...(input.phoneNumber ? { phone_number: input.phoneNumber } : {}),
      ...(input.email ? { email_address: input.email } : {}),
    };
    const result = await pesapalRequest('Transactions/SubmitOrderRequest', {
      method: 'POST',
      body: {
        id: order.merchantReference,
        currency: order.currency,
        amount: order.amount,
        description: 'Morellies Pharmacy POS sale',
        callback_url: publicUrl('/api/pesapal/return'),
        cancellation_url: publicUrl('/api/pesapal/return'),
        notification_id: ipnId,
        billing_address: address,
      },
    });
    if (!result.order_tracking_id || !permittedPesapalRedirect(result.redirect_url))
      throw new Error('Pesapal did not return a valid payment checkout URL.');
    order.orderTrackingId = String(result.order_tracking_id);
    order.redirectUrl = result.redirect_url;
    order.status = 'pending';
    order.updatedAt = new Date().toISOString();
    if (syncStore) await syncStore.savePaymentOrder(order, order.businessId);
    else await persistStore();
    return {
      ...safeOrder(order),
      redirectUrl: order.redirectUrl,
    };
  } catch (error) {
    order.status = 'failed';
    order.error = 'Could not start the Pesapal payment. Check server configuration and try again.';
    order.updatedAt = new Date().toISOString();
    if (syncStore) await syncStore.savePaymentOrder(order, order.businessId);
    else await persistStore();
    throw error;
  }
}

async function refreshPaymentOrder(order, trackingId = order.orderTrackingId) {
  if (finalStatuses.has(order.status)) return order;
  if (!trackingId) return order;
  if (order.orderTrackingId && trackingId !== order.orderTrackingId)
    throw new HttpError(400, 'Payment tracking ID does not match this order.');

  const result = await pesapalRequest(
    `Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(trackingId)}`,
  );
  const status = resolvePesapalStatus(order, result);
  order.orderTrackingId = trackingId;
  order.status = status.status;
  order.updatedAt = new Date().toISOString();
  order.lastCheckedAt = Date.now();
  if (status.error) order.error = status.error;
  if (status.confirmationCode) order.confirmationCode = status.confirmationCode;
  if (status.paymentMethod) order.paymentMethod = status.paymentMethod;
  if (status.paymentAccount) order.paymentAccount = status.paymentAccount;
  if (syncStore) await syncStore.savePaymentOrder(order, order.businessId);
  else await persistStore();
  return order;
}

async function handleIpn(request, response, url) {
  const params =
    request.method === 'GET'
      ? Object.fromEntries(url.searchParams.entries())
      : await parseJsonBody(request);
  const trackingId = String(params.OrderTrackingId || params.orderTrackingId || '');
  const merchantReference = String(
    params.OrderMerchantReference || params.orderMerchantReference || '',
  );
  const order = syncStore
    ? await syncStore.getPaymentOrder(merchantReference)
    : store.orders[merchantReference];
  if (!order || !trackingId) {
    jsonResponse(response, 400, {
      orderNotificationType: 'IPNCHANGE',
      orderTrackingId: trackingId,
      orderMerchantReference: merchantReference,
      status: 500,
    });
    return;
  }

  try {
    await refreshPaymentOrder(order, trackingId);
    jsonResponse(response, 200, {
      orderNotificationType: 'IPNCHANGE',
      orderTrackingId: trackingId,
      orderMerchantReference: merchantReference,
      status: 200,
    });
  } catch (error) {
    console.error('Pesapal IPN verification failed:', error.message);
    jsonResponse(response, 502, {
      orderNotificationType: 'IPNCHANGE',
      orderTrackingId: trackingId,
      orderMerchantReference: merchantReference,
      status: 500,
    });
  }
}

function serveAppFile(requestPath, response) {
  const files = {
    '/': ['frontend/Morellies_Pharmacy.html', 'text/html; charset=utf-8'],
    '/Morellies_Pharmacy.html': ['frontend/Morellies_Pharmacy.html', 'text/html; charset=utf-8'],
    '/morellies-pharmacy-logo.png': ['frontend/morellies-pharmacy-logo.png', 'image/png'],
    '/vendor/dexie.min.js': ['node_modules/dexie/dist/dexie.min.js', 'text/javascript; charset=utf-8'],
    '/vendor/chart.umd.js': ['node_modules/chart.js/dist/chart.umd.js', 'text/javascript; charset=utf-8'],
    '/vendor/fontawesome/css/all.min.css': [
      'node_modules/@fortawesome/fontawesome-free/css/all.min.css',
      'text/css; charset=utf-8',
    ],
    '/vendor/fontawesome/webfonts/fa-solid-900.woff2': [
      'node_modules/@fortawesome/fontawesome-free/webfonts/fa-solid-900.woff2',
      'font/woff2',
    ],
    '/vendor/fontawesome/webfonts/fa-regular-400.woff2': [
      'node_modules/@fortawesome/fontawesome-free/webfonts/fa-regular-400.woff2',
      'font/woff2',
    ],
    '/vendor/fontawesome/webfonts/fa-brands-400.woff2': [
      'node_modules/@fortawesome/fontawesome-free/webfonts/fa-brands-400.woff2',
      'font/woff2',
    ],
  };
  const file = files[requestPath];
  if (!file) return false;
  try {
    const content = readFileSync(path.join(ROOT, file[0]));
    response.writeHead(200, {
      'Content-Type': file[1],
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': content.length,
    });
    response.end(content);
  } catch (error) {
    console.error(`Could not serve ${file[0]}:`, error.message);
    jsonResponse(response, 500, { error: 'The application file could not be loaded.' });
  }
  return true;
}

function paymentReturnPage(response) {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Payment update</title><body style="font:16px system-ui;max-width:560px;margin:12vh auto;padding:24px;color:#1a2233"><h1>Payment update received</h1><p>Return to the Morellies Pharmacy POS. The cashier screen verifies the payment status with Pesapal before recording the sale.</p><button onclick="window.close()">Close this window</button></body></html>`);
}

async function handleRequest(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  try {
    if (request.method === 'GET' && requestUrl.pathname === '/api/health') {
      jsonResponse(response, 200, {
        ok: true,
        pesapalConfigured: configured,
        syncConfigured: Boolean(syncStore),
      });
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/auth/config') {
      if (Boolean(SUPABASE_URL) !== Boolean(SUPABASE_SERVICE_ROLE_KEY)) {
        jsonResponse(response, 200, {
          enabled: false,
          required: process.env.NODE_ENV === 'production',
          directorAvailable: false,
        });
        return;
      }
      const authStatus = syncStore ? await syncStore.authStatus() : { directorAvailable: true };
      jsonResponse(response, 200, {
        enabled: Boolean(syncStore),
        required: process.env.NODE_ENV === 'production',
        directorAvailable: Boolean(authStatus?.directorAvailable),
      });
      return;
    }
    if (Boolean(SUPABASE_URL) !== Boolean(SUPABASE_SERVICE_ROLE_KEY))
      throw new HttpError(503, 'Set both Supabase server environment variables.');
    if (request.method === 'POST' && requestUrl.pathname === '/api/auth/register-director') {
      if (!syncStore) throw new HttpError(503, 'Hosted account registration is not configured.');
      enforceSameOrigin(request);
      enforceRateLimit(request);
      const input = validateAuthInput(await parseJsonBody(request));
      const authStatus = await syncStore.authStatus();
      if (!authStatus?.directorAvailable)
        throw new HttpError(409, 'The director account has already been registered.');
      const authUserId = await createSupabaseAuthUser(input);
      try {
        const user = await syncStore.registerDirector({
          authUserId,
          businessId: randomUUID(),
          appUserId: randomUUID(),
          name: input.name,
          email: input.email,
        });
        jsonResponse(response, 201, { user });
      } catch (error) {
        await deleteSupabaseAuthUser(authUserId);
        throw error;
      }
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/auth/register-invited') {
      if (!syncStore) throw new HttpError(503, 'Hosted account registration is not configured.');
      enforceSameOrigin(request);
      enforceRateLimit(request);
      const body = await parseJsonBody(request);
      const input = validateAuthInput(body);
      const codeHash = String(body.codeHash || '');
      if (!/^[0-9a-f]{64}$/.test(codeHash))
        throw new HttpError(400, 'Enter a valid invitation code.');
      const authUserId = await createSupabaseAuthUser(input);
      try {
        const user = await syncStore.registerInvitedUser({
          authUserId,
          appUserId: randomUUID(),
          name: input.name,
          email: input.email,
          codeHash,
        });
        jsonResponse(response, 201, { user });
      } catch (error) {
        await deleteSupabaseAuthUser(authUserId);
        throw error;
      }
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/auth/login') {
      if (!syncStore) throw new HttpError(503, 'Hosted sign-in is not configured.');
      enforceSameOrigin(request);
      enforceRateLimit(request);
      const body = await parseJsonBody(request);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[^\s@]+@gmail\.com$/i.test(email) || !password)
        throw new HttpError(400, 'Enter a valid Gmail address and password.');
      const tokenPayload = await supabaseAuthRequest('token?grant_type=password', {
        method: 'POST',
        body: { email, password },
      });
      if (!tokenPayload.access_token || !tokenPayload.refresh_token || !tokenPayload.user?.id)
        throw new HttpError(502, 'Supabase did not return a valid sign-in session.');
      const membership = await syncStore.getMembership(tokenPayload.user.id);
      if (!membership || membership.status !== 'active')
        throw new HttpError(403, 'This account is inactive or is not linked to a pharmacy.');
      response.setHeader('Set-Cookie', authCookieHeaders(
        tokenPayload.access_token,
        tokenPayload.refresh_token,
      ));
      jsonResponse(response, 200, {
        user: membership,
        expiresAt: Date.now() + AUTH_COOKIE_MAX_AGE * 1000,
      });
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/auth/session') {
      const { membership } = await authenticateRequest(request, response);
      jsonResponse(response, 200, { user: membership });
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/auth/account') {
      enforceSameOrigin(request);
      const { authUser, membership } = await authenticateRequest(request, response);
      const input = validateAccountUpdate(await parseJsonBody(request));
      if (membership.role !== 'director' &&
          (input.name !== membership.name || input.email !== membership.email || !input.password))
        throw new HttpError(403, 'Staff may only change their own password here.');
      const authUpdate = {};
      if (membership.role === 'director') {
        authUpdate.email = input.email;
        authUpdate.email_confirm = true;
        authUpdate.user_metadata = { full_name: input.name };
      }
      if (input.password) authUpdate.password = input.password;
      await supabaseAuthRequest(`admin/users/${encodeURIComponent(authUser.id)}`, {
        method: 'PUT',
        body: authUpdate,
      });
      const user = membership.role === 'director'
        ? await syncStore.updateAccount(authUser.id, input)
        : membership;
      jsonResponse(response, 200, { user });
      return;
    }
    const managedUserMatch = requestUrl.pathname.match(/^\/api\/auth\/users\/([A-Za-z0-9._:-]{1,100})$/);
    if (request.method === 'POST' && managedUserMatch) {
      enforceSameOrigin(request);
      const { authUser, membership } = await authenticateRequest(request, response);
      if (!['director', 'admin'].includes(membership.role))
        throw new HttpError(403, 'This account may not manage staff.');
      const body = await parseJsonBody(request);
      const input = validateAccountUpdate(body);
      if (body.password) {
        const password = String(body.password);
        if (password.length < 12 || password.length > 128)
          throw new HttpError(400, 'Use a password with 12-128 characters.');
      }
      const role = String(body.role || '');
      const branchId = body.branchId == null ? null : String(body.branchId);
      if (!['admin', 'pharmacist'].includes(role) || !branchId)
        throw new HttpError(400, 'Select a staff role and branch.');
      const user = await syncStore.updateMember(authUser.id, {
        appUserId: managedUserMatch[1],
        name: input.name,
        email: input.email,
        role,
        branchId,
      });
      if (!user?.authUserId)
        throw new HttpError(502, 'The pharmacy database did not return the staff identity.');
      const authUpdate = {
        email: input.email,
        email_confirm: true,
        user_metadata: { full_name: input.name },
      };
      if (body.password) authUpdate.password = String(body.password);
      await supabaseAuthRequest(`admin/users/${encodeURIComponent(user.authUserId)}`, {
        method: 'PUT',
        body: authUpdate,
      });
      delete user.authUserId;
      jsonResponse(response, 200, { user });
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/auth/logout') {
      enforceSameOrigin(request);
      response.setHeader('Set-Cookie', authCookieHeaders());
      jsonResponse(response, 200, { ok: true });
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/sync/config') {
      jsonResponse(response, 200, {
        enabled: Boolean(syncStore),
        intervalMs: 30_000,
      });
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/sync/bootstrap') {
      if (!syncStore) throw new HttpError(503, 'The hosted database is not configured.');
      enforceSameOrigin(request);
      const { authUser } = await authenticateRequest(request, response);
      jsonResponse(response, 200, { business: await syncStore.bootstrap(authUser.id) });
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/sync') {
      const body = await parseJsonBody(request, 5_000_000);
      if (!syncStore) throw new HttpError(503, 'The hosted database is not configured.');
      enforceSameOrigin(request);
      const { authUser } = await authenticateRequest(request, response);
      jsonResponse(response, 200, await syncStore.synchronize(authUser.id, body));
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/pesapal/config') {
      jsonResponse(response, 200, { enabled: configured, currency: CURRENCY });
      return;
    }
    if (
      request.method === 'GET' &&
      requestUrl.pathname === '/api/pesapal/return'
    ) {
      paymentReturnPage(response);
      return;
    }
    if (
      ['GET', 'POST'].includes(request.method) &&
      requestUrl.pathname === '/api/pesapal/ipn'
    ) {
      await handleIpn(request, response, requestUrl);
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/pesapal/orders') {
      enforceSameOrigin(request);
      enforceRateLimit(request);
      const body = await parseJsonBody(request);
      const membership = syncStore
        ? (await authenticateRequest(request, response)).membership
        : null;
      const order = await createPaymentOrder(body, membership);
      jsonResponse(response, 201, order);
      return;
    }
    const orderMatch = requestUrl.pathname.match(/^\/api\/pesapal\/orders\/([A-Za-z0-9._:-]{1,50})$/);
    if (request.method === 'GET' && orderMatch) {
      enforceSameOrigin(request);
      const membership = syncStore
        ? (await authenticateRequest(request, response)).membership
        : null;
      const order = syncStore
        ? await syncStore.getPaymentOrder(orderMatch[1], membership.businessId)
        : store.orders[orderMatch[1]];
      if (!order) throw new HttpError(404, 'Payment order was not found.');
      if (order.status === 'pending') {
        const lastCheckedAt = Number(order.lastCheckedAt || 0);
        if (Date.now() - lastCheckedAt >= 5000) await refreshPaymentOrder(order);
      }
      jsonResponse(response, 200, safeOrder(order));
      return;
    }
    if (request.method === 'GET' && serveAppFile(requestUrl.pathname, response)) return;
    jsonResponse(response, 404, { error: 'Not found.' });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    if (status >= 500) console.error('Request failed:', error.message);
    if (!response.headersSent)
      jsonResponse(response, status, {
        error: status === 500 ? 'The application service could not complete the request.' : error.message,
      });
  }
}

async function startServer() {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535)
    throw new Error('PORT must be a valid TCP port.');
  if (!['sandbox', 'live'].includes(MODE))
    throw new Error('PESAPAL_MODE must be sandbox or live.');
  if (!/^[A-Z]{3}$/.test(CURRENCY)) throw new Error('PESAPAL_CURRENCY must be an ISO currency code.');
  if (Boolean(SUPABASE_URL) !== Boolean(SUPABASE_SERVICE_ROLE_KEY))
    throw new Error('Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  if (!syncStore) await loadStore();
  const server = createServer(handleRequest);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, resolve);
  });
  console.log(`Morellies Pharmacy is available at http://${HOST}:${PORT}`);
  console.log(`Pesapal mode: ${MODE}; credentials ${configured ? 'configured' : 'not configured'}.`);
  console.log(`Supabase storage: ${syncStore ? 'configured' : 'not configured'}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error('Could not start the pharmacy payment server:', error.message);
    process.exitCode = 1;
  });
}

export {
  handleRequest,
  normalizeUgandaPhone,
  resolvePesapalStatus,
  validatePaymentRequest,
};
