import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const SSO_COOKIE_NAME = 'tony_sso';
const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

const authUser = (process.env.SSO_USER || process.env.AUTH_USER || 'tony').trim();
const authPass = process.env.SSO_PASS || process.env.AUTH_PASS || 'ai50';
const authSecret =
  process.env.SSO_SECRET ||
  process.env.AUTH_SECRET ||
  createHash('sha256').update(`ai50:${authUser}:${authPass}`).digest('hex');
const cookieDomain = (process.env.SSO_COOKIE_DOMAIN || process.env.AUTH_COOKIE_DOMAIN || '').trim();

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function sign(payload) {
  return createHmac('sha256', authSecret).update(payload).digest('base64url');
}

export function createSsoToken(username) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifySsoToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!safeEqual(sign(payload), sig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof parsed.u !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed.u;
  } catch {
    return null;
  }
}

/** 判断是否为本机直连请求（非反代/公网域名），本机使用时免登录；可通过 REQUIRE_AUTH=1 强制开启登录。 */
export function isDirectLocalRequest(req) {
  if (process.env.REQUIRE_AUTH === '1' || process.env.REQUIRE_AUTH === 'true') return false;
  const host = req.headers?.host || '';
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  if (req.headers?.['x-forwarded-for'] || req.headers?.['x-forwarded-host'] || req.headers?.['cf-connecting-ip']) return false;
  const addr = req.socket?.remoteAddress || '';
  return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function getAuthUser(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === SSO_COOKIE_NAME) {
      return verifySsoToken(part.slice(idx + 1).trim());
    }
  }
  return isDirectLocalRequest(req) ? authUser : null;
}

export function isAllowedHost(host) {
  if (!host) return false;
  if (/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return true;
  const hostname = host.split(':')[0].toLowerCase();
  if (hostname === 'tonyzou.biz' || hostname.endsWith('.tonyzou.biz')) return true;
  const extra = (process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return extra.includes(hostname);
}

export function isSameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function cookieAttrs(req, maxAge) {
  const https = req.headers['x-forwarded-proto'] === 'https' || req.headers.origin?.startsWith('https://') === true;
  const secure = https ? '; Secure' : '';
  const domain = cookieDomain && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') ? `; Domain=${cookieDomain}` : '';
  return `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${domain}${secure}`;
}

const attempts = new Map();
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

export async function handleAuthRoutes(req, res, route, send, readBody) {
  if (req.method === 'GET' && route === '/api/auth/me') {
    const user = getAuthUser(req);
    send(res, 200, { authenticated: Boolean(user), username: user });
    return true;
  }

  if (req.method === 'POST' && route === '/api/auth/login') {
    const ip = clientIp(req);
    const now = Date.now();
    const rec = attempts.get(ip);
    if (rec && rec.resetAt > now && rec.count >= 10) {
      send(res, 429, { error: '登录尝试过于频繁，请 1 分钟后再试。' });
      return true;
    }
    const input = await readBody(req);
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    if (!safeEqual(username, authUser) || !safeEqual(password, authPass)) {
      attempts.set(ip, rec && rec.resetAt > now ? { count: rec.count + 1, resetAt: rec.resetAt } : { count: 1, resetAt: now + 60_000 });
      send(res, 401, { error: '账号或密码错误。' });
      return true;
    }
    attempts.delete(ip);
    const token = createSsoToken(authUser);
    res.setHeader('Set-Cookie', `${SSO_COOKIE_NAME}=${token}; ${cookieAttrs(req, SESSION_MAX_AGE)}`);
    send(res, 200, { authenticated: true, username: authUser });
    return true;
  }

  if (req.method === 'POST' && route === '/api/auth/logout') {
    res.setHeader('Set-Cookie', `${SSO_COOKIE_NAME}=; ${cookieAttrs(req, 0)}`);
    send(res, 200, { authenticated: false, username: null });
    return true;
  }

  return false;
}
