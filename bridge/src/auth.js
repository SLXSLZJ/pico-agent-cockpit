/**
 * Authentication for the PC bridge daemon.
 *
 * Two ways to obtain the DSH Web owner cookie (never printed, never written to disk):
 *  1. Launch token exchange: GET /?token=<launchToken> -> 303 + Set-Cookie (live GUI startup token).
 *  2. Offline derivation: ~/.dsh/.credentials.yaml -> records["client-connection/browser-session"].payload.secret,
 *     then HMAC-SHA256 over a v1 payload for the exact authority (host:port). This is the fallback that works
 *     against an already-running DSH instance.
 *
 * The cookie is only kept in process memory. Logs record the method, never the value.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';

const DEFAULT_PORT = 10039;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class AuthError extends Error {
  /**
   * @param {string} message human-readable message without secret material
   * @param {string} code stable error code for metadata logging
   */
  constructor(message, code) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

/**
 * Normalize a DSH base URL / authority into the pieces the bridge needs.
 * Accepts "127.0.0.1:10039", "http://127.0.0.1:10039", "http://127.0.0.1:10039/".
 * @param {string} raw CLI value.
 * @returns {{baseUrl:string, authority:string, wsBaseUrl:string}}
 */
export function normalizeDshUrl(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') throw new AuthError('empty --dsh-url', 'invalid-dsh-url');
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    throw new AuthError(`invalid --dsh-url: ${value}`, 'invalid-dsh-url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AuthError(`unsupported protocol for --dsh-url: ${url.protocol}`, 'invalid-dsh-url');
  }
  if (!url.port) url.port = String(DEFAULT_PORT);
  const baseUrl = `${url.protocol}//${url.host}`;
  const wsBaseUrl = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`;
  return { baseUrl, authority: url.host, wsBaseUrl };
}

/** @returns {string} default credentials path (~/.dsh/.credentials.yaml) */
export function defaultCredentialsPath() {
  return path.join(os.homedir(), '.dsh', '.credentials.yaml');
}

/**
 * Read the browser-session HMAC secret from the DSH credentials store.
 * The value stays in memory and is never logged.
 * @param {string} credentialsPath
 * @returns {Buffer}
 */
export function readBrowserSessionSecret(credentialsPath = defaultCredentialsPath()) {
  let text;
  try {
    text = fs.readFileSync(credentialsPath, 'utf8');
  } catch (error) {
    throw new AuthError(
      `DSH credentials not found at ${credentialsPath} (${error.code ?? 'read-error'}); pass --dsh-token <launch-url-or-token> instead`,
      'credentials-missing',
    );
  }
  let doc;
  try {
    doc = YAML.parse(text);
  } catch {
    throw new AuthError('DSH credentials file is not valid YAML', 'credentials-invalid');
  }
  const raw = doc?.records?.['client-connection/browser-session']?.payload?.secret;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new AuthError('DSH credentials contain no client-connection/browser-session secret', 'credentials-invalid');
  }
  const secret = Buffer.from(raw, 'base64url');
  if (secret.length < 16) throw new AuthError('derived DSH browser-session secret is too short', 'credentials-invalid');
  return secret;
}

const b64url = (buffer) => Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Derive the owner cookie exactly like DSH's own `dsh web` boot does.
 * @param {string} authority host[:port] the cookie is scoped to.
 * @param {Buffer} secret browser-session HMAC secret.
 * @param {{days?:number}} [options]
 * @returns {string} "name=value" cookie pair (no attributes).
 */
export function mintOwnerCookie(authority, secret, options = {}) {
  const days = Number.isFinite(options.days) ? options.days : 30;
  const name = `dsh-auth-${b64url(crypto.createHash('sha256').update(authority).digest())}`;
  const now = Date.now();
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + days * 86_400_000 };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64url(crypto.createHmac('sha256', secret).update(body).digest());
  return `${name}=${['v1', body, sig].join('.')}`;
}

/**
 * Parse --dsh-token: either a full launch URL (must be loopback) or a bare launch token.
 * @param {string} input
 * @returns {{token:string, launchUrl:string|null}}
 */
export function parseLaunchToken(input) {
  const value = String(input ?? '').trim();
  if (value === '') throw new AuthError('empty DSH launch token', 'invalid-launch-token');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new AuthError('DSH launch token URL is not a valid URL', 'invalid-launch-token');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new AuthError('DSH launch token URL must be http(s)', 'invalid-launch-token');
    }
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      throw new AuthError(`refusing to send a launch token to non-loopback host ${url.hostname}`, 'remote-launch-token');
    }
    const token = url.searchParams.get('token');
    if (!token) throw new AuthError('DSH launch URL carries no token query parameter', 'invalid-launch-token');
    return { token, launchUrl: url.toString() };
  }
  return { token: value, launchUrl: null };
}

/**
 * Exchange a DSH launch token for the owner cookie (GET /?token= -> 303 Set-Cookie).
 * @param {{launchToken:string, dshUrl:string}} options
 * @returns {Promise<{cookie:string, authority:string, baseUrl:string, via:string}>}
 */
export async function exchangeLaunchToken({ launchToken, dshUrl }) {
  const { token, launchUrl } = parseLaunchToken(launchToken);
  const target = launchUrl ?? new URL('/?token=' + encodeURIComponent(token), normalizeDshUrl(dshUrl).baseUrl).toString();
  let response;
  try {
    response = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new AuthError(`DSH launch-token exchange failed: ${error.cause?.code ?? error.name}`, 'launch-token-unreachable');
  }
  if (response.status !== 302 && response.status !== 303 && response.status !== 307 && response.status !== 200) {
    throw new AuthError(`DSH rejected the launch token (HTTP ${response.status})`, 'launch-token-rejected');
  }
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const authCookie = setCookies.map((line) => line.split(';', 1)[0]).find((pair) => pair.startsWith('dsh-auth-'));
  if (!authCookie) throw new AuthError(`DSH launch-token exchange returned no dsh-auth cookie (HTTP ${response.status})`, 'launch-token-rejected');
  const resolved = normalizeDshUrl(target);
  return { cookie: authCookie, authority: resolved.authority, baseUrl: resolved.baseUrl, via: 'launch-token' };
}

/**
 * Resolve a usable owner cookie: launch token first when provided, credentials derivation otherwise.
 * @param {{dshUrl:string, dshToken?:string, credentialsPath?:string, log?:(line:string)=>void}} options
 * @returns {Promise<{cookie:string, authority:string, baseUrl:string, wsBaseUrl:string, via:string}>}
 */
export async function authenticate({ dshUrl, dshToken, credentialsPath, log = () => {} }) {
  const { baseUrl, authority, wsBaseUrl } = normalizeDshUrl(dshUrl);
  if (dshToken) {
    try {
      const result = await exchangeLaunchToken({ launchToken: dshToken, dshUrl });
      log(`[auth] owner cookie acquired via launch token (base ${result.baseUrl})`);
      return { ...result, wsBaseUrl: result.baseUrl.replace(/^http/, 'ws') };
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      log(`[auth] launch-token exchange failed (${error.code}); falling back to credentials derivation`);
      if (error.code === 'remote-launch-token') throw error;
    }
  }
  const secret = readBrowserSessionSecret(credentialsPath ?? defaultCredentialsPath());
  const cookie = mintOwnerCookie(authority, secret);
  log(`[auth] owner cookie derived offline from credentials for ${authority} (cookie not logged)`);
  return { cookie, authority, baseUrl, wsBaseUrl, via: 'credentials' };
}

export { LOOPBACK_HOSTS };
