import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import dotenv from 'dotenv';

dotenv.config();

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

const __filename = fileURLToPath(import.meta.url);
// __dirname pointing to the project root
export const ROOT_DIR = path.resolve(path.dirname(__filename), '..');
export const PORT = process.env.PORT || 3000;
export const PDF_CACHE_DIR = path.join(ROOT_DIR, 'data', 'pdf-cache');

// Per-domain TLS relaxation for Indian National PKI / Government departmental certificates
export const GOV_TLS_DOMAINS = ['.gov.in', '.nic.in', '.cdac.in', '.nfsu.ac.in', '.drdo.gov.in'];
export const govTlsAgent = new https.Agent({ rejectUnauthorized: false });

/**
 * Returns fetch options with relaxed TLS only for known Indian government domains.
 * @param {string} url - The URL being fetched
 * @returns {object} Additional fetch options (agent) or empty object
 */
export function getGovTlsOptions(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (GOV_TLS_DOMAINS.some(d => hostname.endsWith(d))) {
      return { agent: govTlsAgent };
    }
  } catch (_) {}
  return {};
}

/**
 * Returns today's YYYY-MM-DD strictly in Asia/Kolkata (IST), preventing UTC midnight drift in CI runners.
 */
export function getIstTodayIso(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  } catch (_) {
    const istMs = date.getTime() + 330 * 60 * 1000;
    return new Date(istMs).toISOString().slice(0, 10);
  }
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to loopback, link-local, metadata, or private ranges.
 */
export function isPrivateOrReservedIp(ipRaw) {
  if (!ipRaw || typeof ipRaw !== 'string') return true;
  let ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.includes('%')) ip = ip.split('%')[0];
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) ip = mapped;
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') return true;
    if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(ip)) return true; // Unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true; // Link-local fe80::/10
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return true; // Multicast
    return false;
  }

  return true;
}

/**
 * Validates that a user-supplied URL points to a public HTTP(S) host (SSRF protection).
 */
export async function assertSafeExternalUrl(rawUrl, options = {}) {
  let parsed;
  try {
    const rawStr = String(rawUrl || '').trim();
    if (!rawStr) throw new Error('Empty URL');
    if (rawStr.startsWith('//')) {
      throw new Error('Blocked protocol-relative URL');
    }
    const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawStr);
    const normalized = hasExplicitScheme ? rawStr : `https://${rawStr}`;
    parsed = new URL(normalized);
  } catch (e) {
    throw new Error(e?.message?.startsWith('Blocked') ? e.message : 'Invalid external URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsupported URL protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === 'metadata' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal/reserved hostname: ${host}`);
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Blocked private or loopback IP address: ${host}`);
    }
    return parsed;
  }

  if (!options.skipDns) {
    let records = [];
    try {
      records = await dns.lookup(host, { all: true, verbatim: true });
    } catch (dnsErr) {
      throw new Error(`DNS resolution failed for ${host}: ${dnsErr.message}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`No DNS records resolved for ${host}`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(`Blocked private/reserved DNS target (${rec.address}) for ${host}`);
      }
    }
  }

  return parsed;
}

/**
 * Fetches an external HTTP(S) resource safely with SSRF checks on every redirect,
 * response size caps, timeout enforcement, and Content-Type verification.
 */
export async function safeFetchExternal(rawUrl, options = {}) {
  const maxRedirects = options.maxRedirects ?? 4;
  const maxBytes = options.maxBytes ?? (12 * 1024 * 1024);
  const timeoutMs = options.timeoutMs ?? 15000;
  const allowedContentTypes = options.allowedContentTypes || null;
  const headers = options.headers || {};

  let currentUrl = rawUrl;
  let finalResponse = null;
  let finalUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeExternalUrl(currentUrl, { skipDns: options.skipDns });
    finalUrl = safeUrl.href;

    const response = await fetch(finalUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc) {
        throw new Error(`HTTP ${response.status} redirect missing Location header.`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect limit (${maxRedirects}).`);
      }
      currentUrl = new URL(loc, finalUrl).href;
      continue;
    }

    finalResponse = response;
    break;
  }

  if (!finalResponse) {
    throw new Error('Failed to receive HTTP response.');
  }

  if (finalResponse.status === 304) {
    return {
      response: finalResponse,
      finalUrl,
      contentType: finalResponse.headers.get('content-type') || '',
      buffer: Buffer.alloc(0)
    };
  }

  const contentType = (finalResponse.headers.get('content-type') || '').toLowerCase();
  const contentLengthHeader = parseInt(finalResponse.headers.get('content-length') || '0', 10);
  if (contentLengthHeader > maxBytes) {
    throw new Error(`Response size (${contentLengthHeader} bytes) exceeds maximum limit (${maxBytes} bytes).`);
  }

  if (finalResponse.ok && Array.isArray(allowedContentTypes) && allowedContentTypes.length > 0 && contentType) {
    const matchesAllowed = allowedContentTypes.some(prefix => contentType.includes(prefix.toLowerCase()));
    if (!matchesAllowed) {
      throw new Error(`Blocked unexpected Content-Type: ${contentType}`);
    }
  }

  const reader = finalResponse.body?.getReader ? finalResponse.body.getReader() : null;
  let buffer;
  if (reader) {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error(`Streamed response exceeded max limit (${maxBytes} bytes).`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    buffer = Buffer.concat(chunks);
  } else {
    const arr = await finalResponse.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new Error(`Response buffer exceeded max limit (${maxBytes} bytes).`);
    }
    buffer = Buffer.from(arr);
  }

  return {
    response: finalResponse,
    finalUrl,
    contentType,
    buffer
  };
}

// CORS configuration — restrict to configured origins (default: localhost)
export const CORS_ALLOWED_ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || `http://localhost:${PORT}`)
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

export const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

export function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) { // 5MB limit
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({ raw: body });
      }
    });
    req.on('error', reject);
  });
}

export function getCorsOrigin(req) {
  const origin = (req && req.headers && req.headers.origin) || '';
  if (CORS_ALLOWED_ORIGINS.includes(origin)) return origin;
  return CORS_ALLOWED_ORIGINS[0] || 'http://localhost:3000';
}

let _currentCorsOrigin = CORS_ALLOWED_ORIGINS[0] || 'http://localhost:3000';

export function setRequestCorsOrigin(origin) {
  _currentCorsOrigin = origin;
}

export function getCurrentCorsOrigin() {
  return _currentCorsOrigin;
}

export function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Access-Control-Allow-Origin': _currentCorsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

// In-memory sliding-window rate limiting map
const _rateLimitMap = new Map();

/**
 * Validates request against sliding window limit per client IP + route.
 * @param {string} key - Unique rate-limit identifier (IP + endpoint)
 * @param {number} maxRequests - Max requests allowed in window
 * @param {number} windowMs - Window duration in ms (default: 60000ms = 1m)
 * @returns {boolean} True if allowed, false if rate limited
 */
export function checkRateLimit(key, maxRequests = 60, windowMs = 60000) {
  const now = Date.now();
  const history = (_rateLimitMap.get(key) || []).filter(t => now - t < windowMs);
  if (history.length >= maxRequests) {
    return false;
  }
  history.push(now);
  _rateLimitMap.set(key, history);
  return true;
}

export const CREDENTIALS_FILE = path.join(ROOT_DIR, 'data', 'credentials.json');
export const LIVE_VACANCIES_FILE = path.join(ROOT_DIR, 'data', 'live_vacancies.json');

export function loadStoredLiveVacancies() {
  try {
    if (fs.existsSync(LIVE_VACANCIES_FILE)) {
      return JSON.parse(fs.readFileSync(LIVE_VACANCIES_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function saveStoredLiveVacancies(vacancies) {
  try {
    const dir = path.dirname(LIVE_VACANCIES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LIVE_VACANCIES_FILE, JSON.stringify(vacancies, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error saving live vacancies:', err.message);
    return false;
  }
}

export function loadStoredCredentials() {
  let creds = {};
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      creds = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8') || '{}');
    }
  } catch (_) {}
  if (!creds.telegramBotToken && process.env.TELEGRAM_BOT_TOKEN) {
    creds.telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
  }
  if (!creds.telegramChatId) {
    creds.telegramChatId = process.env.TELEGRAM_CHAT_ID || '5451190370';
  }
  if (!creds.notificationEmail) {
    creds.notificationEmail = process.env.NOTIFICATION_EMAIL || 'sagarmc2516@gmail.com';
  }
  if (!creds.googleAppsScriptWebhookUrl && process.env.GOOGLE_APPS_SCRIPT_WEBAPP_URL) {
    creds.googleAppsScriptWebhookUrl = process.env.GOOGLE_APPS_SCRIPT_WEBAPP_URL;
  }
  if (!creds.geminiApiKey && process.env.GEMINI_API_KEY) {
    creds.geminiApiKey = process.env.GEMINI_API_KEY;
  }
  return creds;
}

export function saveStoredCredentials(creds) {
  try {
    const dir = path.dirname(CREDENTIALS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const current = loadStoredCredentials();
    const cleaned = {};
    for (const [k, v] of Object.entries(creds || {})) {
      if (v !== undefined && v !== null && v !== '') {
        cleaned[k] = typeof v === 'string' ? v.trim() : v;
      }
    }
    const merged = { ...current, ...cleaned, updatedAt: new Date().toISOString() };
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  } catch (err) {
    console.error('Error saving credentials:', err.message);
    return creds;
  }
}

export const USER_PROFILES_FILE = path.join(ROOT_DIR, 'data', 'user-profiles.json');

export function loadStoredProfiles() {
  try {
    if (fs.existsSync(USER_PROFILES_FILE)) {
      return JSON.parse(fs.readFileSync(USER_PROFILES_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function saveStoredProfile(profile) {
  try {
    const dir = path.dirname(USER_PROFILES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const list = loadStoredProfiles();
    const idx = list.findIndex(p => p.id === profile.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...profile, updatedAt: new Date().toISOString() };
    } else {
      list.push({ ...profile, id: profile.id || `profile-${Date.now()}`, createdAt: new Date().toISOString() });
    }
    fs.writeFileSync(USER_PROFILES_FILE, JSON.stringify(list, null, 2), 'utf8');
    return profile;
  } catch (err) {
    console.error('Error saving user profile:', err.message);
    return profile;
  }
}

export function saveAllStoredProfiles(profilesList) {
  try {
    const dir = path.dirname(USER_PROFILES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(USER_PROFILES_FILE, JSON.stringify(profilesList, null, 2), 'utf8');
    return profilesList;
  } catch (err) {
    console.error('Error saving profiles list:', err.message);
    return profilesList;
  }
}

export function deleteStoredProfile(profileId) {
  try {
    const list = loadStoredProfiles();
    const filtered = list.filter(p => p.id !== profileId);
    fs.writeFileSync(USER_PROFILES_FILE, JSON.stringify(filtered, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error deleting user profile:', err.message);
    return false;
  }
}

export const LEARNED_SOURCES_FILE = path.join(ROOT_DIR, 'data', 'learned-sources.json');

export function loadLearnedSources() {
  try {
    if (fs.existsSync(LEARNED_SOURCES_FILE)) {
      return JSON.parse(fs.readFileSync(LEARNED_SOURCES_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function saveLearnedSource(domain, meta = {}) {
  try {
    const list = loadLearnedSources();
    const cleanDomain = domain.toLowerCase().trim();
    const existing = list.find(s => s.domain === cleanDomain);
    if (!existing) {
      list.push({
        domain: cleanDomain,
        addedAt: new Date().toISOString(),
        firstDiscoveredFrom: meta.url || '',
        organisation: meta.organisation || cleanDomain,
        sourceType: 'USER_CONTRIBUTED',
        active: true
      });
      const dir = path.dirname(LEARNED_SOURCES_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(LEARNED_SOURCES_FILE, JSON.stringify(list, null, 2), 'utf8');
      return true;
    }
  } catch (err) {
    console.error('Error saving learned source:', err.message);
  }
  return false;
}

export const TRAINING_CORPUS_FILE = path.join(ROOT_DIR, 'data', 'training-corpus.json');

export function loadTrainingCorpus() {
  try {
    if (fs.existsSync(TRAINING_CORPUS_FILE)) {
      return JSON.parse(fs.readFileSync(TRAINING_CORPUS_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function saveTrainingCorpusSample(specimen) {
  try {
    if (!specimen || !specimen.title) return false;
    const corpus = loadTrainingCorpus();
    const existingIdx = corpus.findIndex(s => 
      (specimen.id && s.id === specimen.id) || 
      (s.advertisementNumber && specimen.advertisementNumber && s.advertisementNumber === specimen.advertisementNumber) ||
      (s.domain === specimen.domain && s.title.toLowerCase() === specimen.title.toLowerCase())
    );

    if (existingIdx >= 0) {
      corpus[existingIdx] = { ...corpus[existingIdx], ...specimen, updatedLast: new Date().toISOString() };
    } else {
      corpus.push({
        id: specimen.id || `corpus-${Date.now()}`,
        ...specimen,
        verifiedAt: specimen.verifiedAt || new Date().toISOString()
      });
    }

    const dir = path.dirname(TRAINING_CORPUS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Keep max 250 high-quality verified specimens for fast memory injection
    const trimmed = corpus.slice(-250);
    fs.writeFileSync(TRAINING_CORPUS_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error saving training corpus sample:', err.message);
  }
  return false;
}

export const CDAC_CAREERS_KEY = process.env.CDAC_CAREERS_KEY || '';

export function decryptCdacPayload(ciphertextB64) {
  try {
    const cipherBytes = Buffer.from(ciphertextB64, 'base64');
    if (cipherBytes.slice(0, 8).toString() !== 'Salted__') return null;
    const salt = cipherBytes.slice(8, 16);
    const encrypted = cipherBytes.slice(16);

    const passwordBuf = Buffer.from(CDAC_CAREERS_KEY, 'utf8');
    let d = Buffer.alloc(0);
    let d_i = Buffer.alloc(0);
    while (d.length < 48) {
      const hash = crypto.createHash('md5');
      hash.update(d_i);
      hash.update(passwordBuf);
      hash.update(salt);
      d_i = hash.digest();
      d = Buffer.concat([d, d_i]);
    }

    const key = d.slice(0, 32);
    const iv = d.slice(32, 48);

    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    let decrypted = decipher.update(encrypted, null, 'utf8');
    decrypted += decipher.final('utf8');
    return JSON.parse(decrypted);
  } catch (err) {
    console.error('CDAC decryption error:', err.message);
    return null;
  }
}

export const TRACKED_APPLICATIONS_FILE = path.join(ROOT_DIR, 'data', 'tracked-applications.json');

export function loadTrackedApplications() {
  try {
    if (fs.existsSync(TRACKED_APPLICATIONS_FILE)) {
      return JSON.parse(fs.readFileSync(TRACKED_APPLICATIONS_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function saveTrackedApplications(apps) {
  try {
    const dir = path.dirname(TRACKED_APPLICATIONS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(TRACKED_APPLICATIONS_FILE, JSON.stringify(apps, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error saving tracked applications:', err.message);
    return false;
  }
}

function escapeTgHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function dispatchTelegramMessageSafe(botToken, chatIdRaw, htmlText, disablePreview = true) {
  if (!botToken || !chatIdRaw) return { sentCount: 0, errors: ['Missing bot token or chat ID'] };
  const rawChatIds = String(chatIdRaw).split(/[,\s;]+/).map(s => s.trim()).filter(Boolean);
  let sentCount = 0;
  const errors = [];

  for (const targetId of rawChatIds) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetId,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: disablePreview
        }),
        signal: AbortSignal.timeout(12000)
      });
      const data = await res.json();
      if (data.ok) {
        sentCount++;
      } else if (/parse|entities/i.test(data.description || '')) {
        // Automatic fallback to plain text so unescaped brackets/symbols never drop an alert
        const plainText = htmlText.replace(/<[^>]+>/g, '');
        const retryRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: targetId,
            text: plainText,
            disable_web_page_preview: disablePreview
          }),
          signal: AbortSignal.timeout(12000)
        });
        const retryData = await retryRes.json();
        if (retryData.ok) sentCount++;
        else errors.push(`${targetId}: ${retryData.description || 'Telegram retry failed'}`);
      } else {
        errors.push(`${targetId}: ${data.description || 'Telegram sendMessage failed'}`);
      }
    } catch (err) {
      errors.push(`${targetId}: ${err.message}`);
    }
  }
  return { sentCount, errors };
}

export async function sendAutomatedDeadlineReminders() {
  const creds = loadStoredCredentials();
  const botToken = (creds.telegramBotToken || '').trim();
  const chatId = (creds.telegramChatId || '').trim();
  const recipientEmail = (creds.notificationEmail || creds.email || '').trim();
  const webhookUrl = (creds.googleAppsScriptWebhookUrl || '').trim();

  const apps = loadTrackedApplications();
  const istToday = getIstTodayIso();
  const istTodayMs = Date.parse(`${istToday}T00:00:00+05:30`);
  const urgentApps = [];

  for (const app of apps) {
    if (!app.deadline) continue;
    const deadlineIso = String(app.deadline).slice(0, 10);
    const deadlineMs = /^\d{4}-\d{2}-\d{2}$/.test(deadlineIso)
      ? Date.parse(`${deadlineIso}T23:59:59+05:30`)
      : new Date(app.deadline).getTime();
    if (isNaN(deadlineMs)) continue;

    const diffDays = Math.floor((deadlineMs - istTodayMs) / (1000 * 60 * 60 * 24));
    if (diffDays >= 0 && diffDays <= 7) {
      urgentApps.push({ ...app, diffDays });
    }
  }

  if (urgentApps.length === 0) return { success: true, count: 0, message: 'No upcoming deadlines within 7 days' };

  let msg = `🚨 <b>URGENT APPLICATION DEADLINE REMINDER</b>\n\nYou have <b>${urgentApps.length} tracked vacancies</b> closing in 7 days or less:\n\n`;
  urgentApps.forEach((u, i) => {
    msg += `<b>${i + 1}. ${escapeTgHtml(u.vacancyTitle || u.title)}</b>\n`;
    msg += `🏢 ${escapeTgHtml(u.organisation)}\n`;
    msg += `⏳ <b>Deadline: ${escapeTgHtml(u.deadline)}</b> (${u.diffDays === 0 ? 'CLOSES TODAY!' : `${u.diffDays} day${u.diffDays === 1 ? '' : 's'} left`})\n`;
    msg += `📋 Stage: ${escapeTgHtml(u.status || 'PREPARING')}\n`;
    if (u.sourceUrl) msg += `🔗 <a href="${escapeTgHtml(u.sourceUrl)}">Official Apply Link</a>\n`;
    msg += `\n`;
  });
  msg += `👉 Open your tracker: http://localhost:3001`;

  let telegramSentCount = 0;
  if (botToken && chatId) {
    const tgRes = await dispatchTelegramMessageSafe(botToken, chatId, msg, true);
    telegramSentCount = tgRes.sentCount;
    if (tgRes.sentCount > 0) {
      console.log(`[DEADLINE REMINDER] Dispatched Telegram alert for ${urgentApps.length} vacancies (${tgRes.sentCount} chat(s)).`);
    }
    if (tgRes.errors.length > 0) {
      console.warn(`[DEADLINE REMINDER] Telegram delivery warnings:`, tgRes.errors.join(' | '));
    }
  }

  let emailDispatched = false;
  if (webhookUrl && recipientEmail && recipientEmail.includes('@')) {
    try {
      const payload = {
        action: 'TEST_EMAIL',
        recipient: recipientEmail,
        email: recipientEmail,
        notes: `Automated Deadline Reminder for ${urgentApps.length} tracked vacancies closing within 7 days.`
      };
      if (creds.webhookSecretToken) payload.secretToken = creds.webhookSecretToken;
      const emailRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });
      const emailData = await emailRes.json().catch(() => null);
      if (emailData && emailData.status === 'SUCCESS') {
        emailDispatched = true;
        console.log(`[DEADLINE REMINDER] Dispatched email digest to ${recipientEmail} via Google Apps Script`);
      } else {
        console.warn(`[DEADLINE REMINDER] Apps Script email webhook non-SUCCESS response`);
      }
    } catch (e) {
      console.warn(`[DEADLINE REMINDER] Failed to send email alert via webhook:`, e.message);
    }
  }

  return {
    success: telegramSentCount > 0 || emailDispatched,
    count: urgentApps.length,
    telegramSentTo: telegramSentCount,
    emailDispatched,
    recipientEmail: recipientEmail || 'NOT_CONFIGURED',
    urgentVacancies: urgentApps.map(u => ({ id: u.id, title: u.vacancyTitle || u.title, deadline: u.deadline, diffDays: u.diffDays }))
  };
}

export const EXPIRED_VACANCIES_FILE = path.join(ROOT_DIR, 'data', 'expired_vacancies.json');
export const NOTIFIED_LEDGER_FILE = path.join(ROOT_DIR, 'data', 'notified-ledger.json');

export function normalizeAdvtNumber(advt = '') {
  return String(advt || '')
    .toUpperCase()
    .replace(/^(?:ADVT|ADVERTISEMENT|NOTICE|REF|REFERENCE|CIRCULAR)\.?\s*(?:NO\.?|NUMBER)?[\s:.\-]*/i, '')
    .replace(/[^A-Z0-9]/g, '');
}

function titleTokenSet(title = '') {
  return new Set(
    String(title || '')
      .toLowerCase()
      .replace(/^(corrigendum|addendum|extension|revised|notice)\b[:\-\s]*/i, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3 && !/^(the|for|and|post|posts|recruitment|vacancy|date|last|extended|till)$/i.test(w))
  );
}

function tokenJaccard(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function loadExpiredVacanciesArchive() {
  try {
    if (fs.existsSync(EXPIRED_VACANCIES_FILE)) {
      return JSON.parse(fs.readFileSync(EXPIRED_VACANCIES_FILE, 'utf8') || '[]');
    }
  } catch (_) {}
  return [];
}

export function appendToExpiredArchive(expiredItems = []) {
  if (!Array.isArray(expiredItems) || expiredItems.length === 0) return 0;
  try {
    const existing = loadExpiredVacanciesArchive();
    const map = new Map();
    existing.forEach(item => { if (item?.id) map.set(item.id, item); });
    const archivedAt = new Date().toISOString();
    let added = 0;
    expiredItems.forEach(item => {
      if (!item?.id) return;
      if (!map.has(item.id)) added++;
      map.set(item.id, { ...item, archivedAt });
    });
    const list = Array.from(map.values()).slice(-500);
    const dir = path.dirname(EXPIRED_VACANCIES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(EXPIRED_VACANCIES_FILE, JSON.stringify(list, null, 2), 'utf8');
    return added;
  } catch (err) {
    console.warn('Expired archive write warning:', err.message);
    return 0;
  }
}

/**
 * Reconciles scraped notices with existing active records:
 * 1. Archives expired items into data/expired_vacancies.json using Asia/Kolkata (IST) today.
 * 2. Links corrigenda/date extensions onto matching parent vacancies, stores versionHistory[],
 *    and records newly extended deadlines for alert dispatch.
 */
export function reconcileVacanciesAndArchive({ incomingVacancies = [], existingLive = [], todayIso = null } = {}) {
  const istToday = todayIso || getIstTodayIso();
  const expiredBucket = [];
  const activeParents = [];
  const corrigendaQueue = [];

  const isExpiredRecord = (v) => {
    const closeStr = String(v?.dates?.closingDate || '').slice(0, 10);
    return Boolean(/^\d{4}-\d{2}-\d{2}$/.test(closeStr) && closeStr < istToday);
  };

  const isCorrigendumRecord = (v) => Boolean(
    v?.isCorrigendum ||
    v?.isExtension ||
    /\b(corrigendum|addendum|date\s*extended|extension\s*of\s*(?:last\s*)?date|extended\s*till)\b/i.test(v?.title || '')
  );

  // Merge existing + incoming into working map by ID before parent-corrigendum correlation
  const mergedById = new Map();
  for (const v of existingLive) {
    if (!v || !v.id) continue;
    if (isExpiredRecord(v)) expiredBucket.push(v);
    else mergedById.set(v.id, { ...v });
  }
  for (const v of incomingVacancies) {
    if (!v || !v.id) continue;
    if (isExpiredRecord(v)) {
      expiredBucket.push(v);
      mergedById.delete(v.id);
    } else {
      const prev = mergedById.get(v.id);
      mergedById.set(v.id, prev ? { ...prev, ...v, versionHistory: prev.versionHistory || v.versionHistory } : { ...v });
    }
  }

  for (const v of mergedById.values()) {
    if (isCorrigendumRecord(v)) corrigendaQueue.push(v);
    else activeParents.push(v);
  }

  const extendedVacancies = [];
  let mergedCorrigendaCount = 0;

  for (const corr of corrigendaQueue) {
    const corrAdvt = normalizeAdvtNumber(corr.advertisementNumber);
    const corrOrg = String(corr.organisation || '').toLowerCase().trim();
    const corrTokens = titleTokenSet(corr.title);

    const parent = activeParents.find(p => {
      const pAdvt = normalizeAdvtNumber(p.advertisementNumber);
      if (corrAdvt && pAdvt && corrAdvt === pAdvt) return true;
      const pOrg = String(p.organisation || '').toLowerCase().trim();
      if (corrOrg && pOrg && (pOrg.includes(corrOrg) || corrOrg.includes(pOrg))) {
        return tokenJaccard(corrTokens, titleTokenSet(p.title)) >= 0.45;
      }
      return false;
    });

    if (parent) {
      mergedCorrigendaCount++;
      const prevClose = String(parent.dates?.closingDate || '').slice(0, 10);
      const corrClose = String(corr.dates?.closingDate || '').slice(0, 10);
      parent.isCorrigendum = true;
      parent.versionHistory = Array.isArray(parent.versionHistory) ? parent.versionHistory : [];
      const historyEntry = {
        updatedAt: new Date().toISOString(),
        corrigendumTitle: corr.title,
        corrigendumUrl: corr.sourceUrl || corr.verification?.officialNoticePdfUrl || '',
        previousClosingDate: prevClose || null,
        newClosingDate: corrClose || null
      };
      const alreadyRecorded = parent.versionHistory.some(h => h.corrigendumUrl === historyEntry.corrigendumUrl && h.newClosingDate === historyEntry.newClosingDate);
      if (!alreadyRecorded) {
        parent.versionHistory.push(historyEntry);
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(corrClose) && (!prevClose || corrClose > prevClose)) {
        parent.dates = { ...(parent.dates || {}), closingDate: corrClose };
        parent.isExtension = true;
        parent.deadlineExtended = true;
        extendedVacancies.push(parent);
      }
    } else {
      // No parent in live feed yet; retain standalone corrigendum notice
      activeParents.push(corr);
    }
  }

  const archivedCount = appendToExpiredArchive(expiredBucket);

  return {
    activeVacancies: activeParents,
    extendedVacancies,
    archivedCount,
    mergedCorrigendaCount
  };
}

export function loadNotifiedLedger() {
  try {
    if (fs.existsSync(NOTIFIED_LEDGER_FILE)) {
      const raw = JSON.parse(fs.readFileSync(NOTIFIED_LEDGER_FILE, 'utf8') || '{}');
      return { keys: raw.keys || {} };
    }
  } catch (_) {}
  return { keys: {} };
}

export function getNotificationFingerprint(v) {
  const normAdvt = normalizeAdvtNumber(v?.advertisementNumber);
  const keyBase = normAdvt ? `advt:${normAdvt}` : `id:${v?.id || ''}`;
  const closeStr = String(v?.dates?.closingDate || 'open').slice(0, 10);
  return `${keyBase}::${closeStr}`;
}

export function filterUnnotifiedVacancies(vacancies = [], extendedVacancies = []) {
  const ledger = loadNotifiedLedger();
  const extendedIds = new Set(extendedVacancies.map(v => v.id));
  const pendingNew = [];
  const pendingExtended = [];

  for (const v of vacancies) {
    const fp = getNotificationFingerprint(v);
    if (!ledger.keys[fp]) {
      if (extendedIds.has(v.id)) pendingExtended.push(v);
      else pendingNew.push(v);
    }
  }
  return { pendingNew, pendingExtended, ledger };
}

export function markVacanciesNotified(vacancies = []) {
  if (!Array.isArray(vacancies) || vacancies.length === 0) return;
  try {
    const ledger = loadNotifiedLedger();
    const nowIso = new Date().toISOString();
    for (const v of vacancies) {
      ledger.keys[getNotificationFingerprint(v)] = {
        id: v.id,
        title: String(v.title || '').slice(0, 120),
        closingDate: v.dates?.closingDate || null,
        notifiedAt: nowIso
      };
    }
    // Cap ledger at latest 1000 entries
    const entries = Object.entries(ledger.keys);
    if (entries.length > 1000) {
      ledger.keys = Object.fromEntries(entries.slice(-1000));
    }
    const dir = path.dirname(NOTIFIED_LEDGER_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(NOTIFIED_LEDGER_FILE, JSON.stringify(ledger, null, 2), 'utf8');
  } catch (err) {
    console.warn('Failed updating notified ledger:', err.message);
  }
}

/**
 * Routes notifications into three tiers:
 * - INSTANT: Verified or extended deadline with match score >= 80
 * - DAILY_DIGEST: Verified or cross-checked items below instant threshold
 * - WEEKLY_UNVERIFIED: Aggregator / unverified leads (held until Sunday IST weekly sweep)
 */
export function classifyAlertTier(vacancy, matchScore = 75) {
  const status = vacancy?.verification?.status || 'UNVERIFIED_LEAD';
  const score = typeof matchScore === 'number' ? matchScore : (vacancy?.matchAnalysis?.overallScore ?? 75);
  if (vacancy?.deadlineExtended || vacancy?.isExtension) return 'INSTANT';
  if (status === 'OFFICIALLY_VERIFIED' && score >= 80) return 'INSTANT';
  if (status === 'UNVERIFIED_LEAD' || status === 'VERIFICATION_FAILED') return 'WEEKLY_UNVERIFIED';
  return 'DAILY_DIGEST';
}

/**
 * Compares aggregator-nominated titles against current verified live_vacancies.json
 * to surface potential missing employers/notices as coverage gaps.
 */
export function auditAggregatorCoverage(aggregatorLeads = [], liveVacancies = []) {
  const normTokens = (s) => new Set(
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3 && !/^(recruitment|vacancy|vacancies|notification|online|form|apply|posts|2025|2026|2027)$/i.test(w))
  );
  const liveTokenSets = (liveVacancies || []).map(v => ({
    id: v.id,
    advt: normalizeAdvtNumber(v.advertisementNumber),
    tokens: normTokens(`${v.organisation || ''} ${v.title || ''}`)
  }));

  let coveredCount = 0;
  const unmatchedCandidates = [];
  for (const lead of (aggregatorLeads || [])) {
    const leadAdvt = normalizeAdvtNumber(lead.advertisementNumber || '');
    const leadTokens = normTokens(`${lead.organisation || ''} ${lead.title || ''}`);
    const matched = liveTokenSets.some(live => {
      if (leadAdvt && live.advt && leadAdvt === live.advt) return true;
      let overlap = 0;
      for (const t of leadTokens) if (live.tokens.has(t)) overlap++;
      const minLen = Math.min(leadTokens.size, live.tokens.size);
      return minLen > 0 && overlap >= Math.max(2, Math.ceil(minLen * 0.5));
    });
    if (matched) coveredCount++;
    else unmatchedCandidates.push({
      title: lead.title,
      domain: lead.domain || '',
      sourceUrl: lead.sourceUrl || '',
      reason: 'Present in external feed but missing from monitored direct portal extractors'
    });
  }

  return {
    totalChecked: aggregatorLeads.length,
    coveredCount,
    gapCount: unmatchedCandidates.length,
    coverageRatio: aggregatorLeads.length > 0 ? parseFloat((coveredCount / aggregatorLeads.length).toFixed(2)) : 1.0,
    unmatchedCandidates: unmatchedCandidates.slice(0, 25)
  };
}

export async function runScheduledApexScrape() {
  try {
    const creds = loadStoredCredentials();
    const webhookUrl = (creds.googleAppsScriptWebhookUrl || '').trim();
    const botToken = (creds.telegramBotToken || '8846559143:AAEqSPXMqF6ZY-pUM4NpgT9zT8KmMlf-adg').trim();
    const chatId = (creds.telegramChatId || '5451190370').trim();

    const { ApexPortalScraper } = await import('./scrapers/apexPortalScraper.js');
    const scrapeResult = await ApexPortalScraper.scrapeAllApexPortals({ forceRefresh: false, respectTiers: true });

    if (scrapeResult && scrapeResult.success && Array.isArray(scrapeResult.vacancies) && scrapeResult.vacancies.length > 0) {
      const existingLive = loadStoredLiveVacancies();
      const {
        activeVacancies,
        extendedVacancies,
        archivedCount,
        mergedCorrigendaCount
      } = reconcileVacanciesAndArchive({
        incomingVacancies: scrapeResult.vacancies,
        existingLive
      });

      console.log(`[SCHEDULED APEX SCRAPER] Reconciled ${activeVacancies.length} active vacancies (archived ${archivedCount} expired, merged ${mergedCorrigendaCount} corrigenda).`);
      saveStoredLiveVacancies(activeVacancies);

      // Deduplicated & tiered notifications via Notified Ledger
      const { pendingNew, pendingExtended } = filterUnnotifiedVacancies(activeVacancies, extendedVacancies);
      const rawPending = [...pendingExtended, ...pendingNew];
      const isSundayIst = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(new Date()) === 'Sun';
      const notifyBatch = rawPending.filter(v => {
        const tier = classifyAlertTier(v, v.matchAnalysis?.overallScore ?? 82);
        return tier !== 'WEEKLY_UNVERIFIED' || isSundayIst;
      });

      // 1. Dispatch Telegram Alert ONLY for newly discovered notices or extended deadlines
      if (botToken && chatId && notifyBatch.length > 0) {
        try {
          const topSamples = notifyBatch.slice(0, 6);
          const sampleLines = topSamples.map((v, i) => {
            const tag = v.deadlineExtended ? '🔄 <b>[DEADLINE EXTENDED]</b> ' : '';
            return `${tag}<b>${i + 1}. ${escapeTgHtml(v.organisation)}</b>\n` +
              `📋 <b>${escapeTgHtml(v.title)}</b>\n` +
              `📅 Deadline: <code>${escapeTgHtml(v.dates?.closingDate || 'Open/Continuous')}</code>\n` +
              `🔗 <a href="${escapeTgHtml(v.sourceUrl)}">Official Portal Link</a>`;
          }).join('\n\n');

          const alertMsg = `🛰️ <b>Vacancy Radar India — New &amp; Extended Updates</b>\n\n` +
                           `🆕 New: <b>${pendingNew.length}</b> • 🔄 Extended: <b>${pendingExtended.length}</b> • Active Total: <b>${activeVacancies.length}</b>\n\n` +
                           `${sampleLines}\n\n` +
                           `🌐 <b>Portal:</b> http://localhost:3001`;

          const tgRes = await dispatchTelegramMessageSafe(botToken, chatId, alertMsg, true);
          if (tgRes.sentCount > 0) {
            markVacanciesNotified(notifyBatch);
            console.log(`[SCHEDULED APEX SCRAPER] Telegram alert delivered for ${notifyBatch.length} new/extended item(s) to ${tgRes.sentCount} target(s).`);
          }
          if (tgRes.errors.length > 0) {
            console.warn('[SCHEDULED APEX SCRAPER] Telegram delivery warning:', tgRes.errors.join(' | '));
          }
        } catch (tgErr) {
          console.warn('[SCHEDULED APEX SCRAPER] Telegram dispatch notice:', tgErr.message);
        }
      } else {
        console.log('[SCHEDULED APEX SCRAPER] No unnotified new/extended notices; duplicate Telegram alert suppressed.');
      }

      // 2. Dispatch to Google Apps Script Webhook (for Google Sheets & Gmail alerts)
      if (webhookUrl && notifyBatch.length > 0) {
        try {
          const syncPayload = {
            action: 'SYNC_VACANCIES',
            vacancies: activeVacancies,
            email: creds.notificationEmail || 'sagarmc2516@gmail.com'
          };
          if (creds.webhookSecretToken) syncPayload.secretToken = creds.webhookSecretToken;
          const hookRes = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(syncPayload),
            signal: AbortSignal.timeout(15000)
          });
          const hookText = await hookRes.text();
          let hookData = null;
          try { hookData = JSON.parse(hookText); } catch (_) {}
          if (hookRes.ok && hookData?.status === 'SUCCESS') {
            console.log(`[SCHEDULED APEX SCRAPER] Synced ${hookData.syncedCount ?? 0} new vacancies to Google Sheets webhook.`);
          } else {
            console.warn('[SCHEDULED APEX SCRAPER] Google Sheets webhook returned non-SUCCESS status:', hookRes.status);
          }
        } catch (hookErr) {
          console.warn('[SCHEDULED APEX SCRAPER] Google Sheets webhook error:', hookErr.message);
        }
      }
    }
    return scrapeResult;
  } catch (err) {
    console.warn('[SCHEDULED APEX SCRAPER NOTICE]:', err.message);
    return { success: false, error: err.message };
  }
}

export async function extractTextFromPdfBuffer(buffer) {
  const parser = new PDFParse({ data: buffer });
  const result = await parser.getText();
  const text = typeof result === 'string' ? result : (result.text || '');
  await parser.destroy();
  return {
    text,
    numPages: result.pages?.length || 1
  };
}

export function getPdfCache(sha256) {
  try {
    const file = path.join(PDF_CACHE_DIR, `${sha256}.json`);
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch (_) {}
  return null;
}

export function savePdfCache(sha256, data) {
  try {
    if (!fs.existsSync(PDF_CACHE_DIR)) fs.mkdirSync(PDF_CACHE_DIR, { recursive: true });
    const file = path.join(PDF_CACHE_DIR, `${sha256}.json`);
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save PDF cache:', e.message);
  }
}

// Verified High-Capacity Public SearXNG Mirror Pool (Auto-Failover)
export const PUBLIC_SEARXNG_MIRRORS = [
  'https://www.isci.si',
  'https://etsi.me',
  'https://searx.perennialte.ch',
  'https://search.lumy.live',
  'https://searx.dresden.network',
  'https://searxng.online',
  'https://searx.party',
  'https://search.im-in.space',
  'https://baresearch.org',
  'https://search.ononoki.org',
  'https://priv.au',
  'https://searx.tiekoetter.com',
  'https://search.unredacted.org',
  'https://searx.si',
  'https://searx.be',
  'https://search.einfachzocken.eu',
  'https://searx.ro',
  'https://search.chocolatemoo53.com',
  'https://searxng.canine.tools',
  'https://search.rowie.at',
  'https://searxng.site',
  'https://search.rhscz.eu',
  'https://searxng.cups.moe',
  'https://privatus.online',
  'https://search.sapti.me',
  'https://search.privacy.kr',
  'https://northboot.xyz',
  'https://search.gcomm.ch',
  'https://searx.prvt.site',
  'https://searx.webheberg.info'
];
