/**
 * Vacancy Radar India - Optional Playwright Headless SPA Scraper Fallback
 *
 * Used strictly as a resilient fallback when a government or PSU careers portal
 * renders vacancies dynamically via Angular/React/SPA JavaScript (e.g., empty `<app-root>`
 * or `<div id="root">`) where raw HTTP `fetch()` receives zero anchor/table rows.
 *
 * Zero-cost & fail-safe: resolves local Playwright/Chrome or CI Playwright dynamically
 * and degrades gracefully if browser binaries are unavailable in the host environment.
 */

import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

function loadPlaywrightChromium() {
  const candidates = [
    'playwright',
    'playwright-core',
    'C:\\Program Files\\Magnet Forensics\\Magnet AXIOM\\AXIOM Process\\.playwright\\package'
  ];

  for (const mod of candidates) {
    try {
      const pkg = require(mod);
      if (pkg?.chromium) return pkg.chromium;
    } catch (_) {}
  }
  return null;
}

function findChromeExecutable() {
  const paths = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);

  return paths.find(p => {
    try { return fs.existsSync(p); } catch (_) { return false; }
  });
}

/**
 * Checks whether raw HTML appears to be an empty client-side SPA shell.
 */
export function isLikelySpaShell(html = '') {
  if (!html || typeof html !== 'string') return false;
  const trimmed = html.trim();
  if (trimmed.length < 400) return true;
  const hasSpaMount = /<(?:app-root|div\s+id=["'](?:root|app|__next)["'])\b/i.test(trimmed);
  const anchorCount = (trimmed.match(/<a\s+/gi) || []).length;
  return hasSpaMount && anchorCount < 5;
}

/**
 * Fetches rendered DOM HTML using headless Chromium if available.
 */
export async function fetchRenderedHtmlWithPlaywright(url, timeoutMs = 15000) {
  const chromium = loadPlaywrightChromium();
  if (!chromium) {
    return { supported: false, html: '', reason: 'Playwright runtime not available in environment' };
  }

  let browser = null;
  try {
    const executablePath = findChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    await page.waitForTimeout(800);
    const html = await page.content();
    return { supported: true, html };
  } catch (err) {
    return { supported: true, html: '', reason: err.message };
  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
  }
}
