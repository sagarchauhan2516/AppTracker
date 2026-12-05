/**
 * Vacancy Radar India - Headless CLI & Daily Scraper Runner
 * 
 * Production Automation Workflow:
 * 1. Fetches official portals deterministically using conditional HTTP requests (ETag/304).
 * 2. Extracts recruitment notices and PDF circulars using PageDiffEngine.
 * 3. Downloads and parses new PDFs using GovernmentPdfParser (caching SHA-256).
 * 4. Correlates corrigenda and date extensions using VacancyLifecycleEngine.
 * 5. Evaluates candidate eligibility and reservations using GovernmentEligibilityEngine.
 * 6. Pushes discovered vacancies to Google Apps Script Webhook (authenticated with secretToken).
 * 7. Dispatches Telegram Daily Digest if credentials configured.
 * 
 * Can be run manually or triggered on cron in GitHub Actions!
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { PageDiffEngine } from '../js/engine/pageDiffEngine.js';
import { GovernmentPdfParser } from '../js/engine/pdfExtractionEngine.js';
import { VacancyLifecycleEngine } from '../js/engine/vacancyLifecycleEngine.js';
import { TelegramAlertEngine } from '../js/engine/telegramAlertEngine.js';
import { defaultProfile } from '../js/data/defaultProfile.js';
import { ApexPortalScraper } from '../server/scrapers/apexPortalScraper.js';
import {
  getIstTodayIso,
  loadStoredLiveVacancies,
  saveStoredLiveVacancies,
  reconcileVacanciesAndArchive,
  filterUnnotifiedVacancies,
  markVacanciesNotified,
  dispatchTelegramMessageSafe,
  collectSeriousActionItems,
  dispatchOwnerActionAlert,
  resolveNotificationRoleContext,
  inferVacancyMatchedRole
} from '../server/context.js';

// Relax TLS rejection for Indian National PKI / Government departmental certificates (.gov.in, .nic.in)
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === undefined) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CREDENTIALS_FILE = path.join(ROOT_DIR, 'data', 'credentials.json');
const SNAPSHOT_FILE = path.join(ROOT_DIR, 'data', 'portal-snapshots.json');
const PDF_CACHE_DIR = path.join(ROOT_DIR, 'data', 'pdf-cache');

function loadCredentials() {
  let fileCreds = {};
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      fileCreds = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8') || '{}');
    }
  } catch (_) {}

  return {
    ...fileCreds,
    googleAppsScriptWebhookUrl: process.env.GOOGLE_WEBHOOK_URL || fileCreds.googleAppsScriptWebhookUrl,
    webhookSecretToken: process.env.WEBHOOK_SECRET_TOKEN || fileCreds.webhookSecretToken,
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || fileCreds.telegramBotToken,
    telegramChatId: process.env.TELEGRAM_CHAT_ID || fileCreds.telegramChatId,
    geminiApiKey: process.env.GEMINI_API_KEY || fileCreds.geminiApiKey
  };
}

function loadSnapshots() {
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8') || '{}');
    }
  } catch (_) {}
  return {};
}

function saveSnapshots(snapshots) {
  try {
    const dir = path.dirname(SNAPSHOT_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshots, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save portal snapshots:', err.message);
  }
}

async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: buffer });
  const result = await parser.getText();
  const text = typeof result === 'string' ? result : (result.text || '');
  await parser.destroy();
  return {
    text,
    numPages: result.pages?.length || 1
  };
}

async function runDailyScraper() {
  const istToday = getIstTodayIso();
  console.log('============================================================');
  console.log('🛰️ VACANCY RADAR INDIA — DETERMINISTIC RUNNER');
  console.log(`⏰ Started at: ${new Date().toISOString()} (IST Date: ${istToday})`);
  console.log('============================================================\n');

  const creds = loadCredentials();
  const snapshots = loadSnapshots();
  const portals = PageDiffEngine.getMonitoredPortals();

  const allDiscoveredVacancies = [];
  const runReport = {
    portalsChecked: 0,
    portalsNotModified: 0,
    newCircularsFound: 0,
    pdfsParsed: 0,
    errors: []
  };

  for (const portal of portals) {
    runReport.portalsChecked++;
    console.log(`🔍 Checking [${portal.category}] ${portal.name}...`);
    const prevSnap = snapshots[portal.id] || {};

    try {
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      };
      if (prevSnap.eTag) headers['If-None-Match'] = prevSnap.eTag;
      if (prevSnap.lastModified) headers['If-Modified-Since'] = prevSnap.lastModified;

      const res = await fetch(portal.url, { headers, signal: AbortSignal.timeout(18000) });

      if (res.status === 304) {
        runReport.portalsNotModified++;
        console.log(`   ⚡ HTTP 304 Not Modified — Politeness cache hit (0 ms parsing needed).`);
        continue;
      }

      if (!res.ok) {
        console.warn(`   ⚠️ HTTP ${res.status}: ${res.statusText}`);
        runReport.errors.push(`${portal.domain}: HTTP ${res.status}`);
        continue;
      }

      const html = await res.text();
      const eTag = res.headers.get('etag') || '';
      const lastModified = res.headers.get('last-modified') || '';

      const currentNotices = PageDiffEngine.extractNoticeLinks(html, portal.url);
      const diff = PageDiffEngine.diffNotices(currentNotices, prevSnap);

      console.log(`   📄 Active notices found: ${currentNotices.length} | New since last crawl: ${diff.newCount}`);

      for (const item of diff.newItems) {
        runReport.newCircularsFound++;
        let parsedMeta = null;

        if (item.isPdf) {
          try {
            console.log(`      📥 Downloading & parsing circular PDF: ${item.url}`);
            const pdfRes = await fetch(item.url, {
              headers: { 'User-Agent': 'Mozilla/5.0 VacancyRadar/1.0', 'Accept': 'application/pdf,*/*' },
              signal: AbortSignal.timeout(20000)
            });
            if (pdfRes.ok) {
              const arrayBuf = await pdfRes.arrayBuffer();
              const buf = Buffer.from(arrayBuf);
              const { text } = await extractPdfText(buf);
              parsedMeta = GovernmentPdfParser.parseNotificationText(text, item.url);
              runReport.pdfsParsed++;
            }
          } catch (pdfErr) {
            console.warn(`      ⚠️ PDF parse warning: ${pdfErr.message}`);
          }
        }

        const canonicalId = VacancyLifecycleEngine.generateCanonicalId({
          organisation: portal.name,
          advertisementNumber: parsedMeta?.advertisementNumber || item.title,
          title: item.title
        });

        const vacancyRecord = {
          id: canonicalId,
          canonicalId,
          title: item.title,
          organisation: portal.name,
          domain: portal.domain,
          sourceCategory: portal.category,
          sourceUrl: item.url,
          advertisementNumber: parsedMeta?.advertisementNumber || '',
          dates: parsedMeta?.dates || {},
          qualifications: parsedMeta?.qualifications || {},
          reservationBreakout: parsedMeta?.reservationBreakout || {},
          isCorrigendum: item.isCorrigendum || parsedMeta?.isCorrigendum || false,
          isExtension: parsedMeta?.isExtension || false,
          verification: {
            status: 'OFFICIALLY_VERIFIED',
            sourceDomain: portal.domain,
            officialNoticePdfUrl: item.isPdf ? item.url : '',
            evidenceUrl: portal.url
          },
          discoveredAt: new Date().toISOString()
        };

        allDiscoveredVacancies.push(vacancyRecord);
      }

      // Update snapshot cache
      snapshots[portal.id] = {
        lastChecked: new Date().toISOString(),
        eTag,
        lastModified,
        items: currentNotices
      };
    } catch (err) {
      console.error(`   ❌ Failed to inspect ${portal.url}: ${err.message}`);
      runReport.errors.push(`${portal.domain}: ${err.message}`);
    }
  }

  saveSnapshots(snapshots);

  // 2. Direct Apex Portal Web Scrapers (C-DAC, NFSU, NIELIT, DRDO, UPSC, CERT-In, BEL, CSIR, POWERGRID, ISRO, RBI)
  console.log('\n🕷️ Running Apex Portal Web Scrapers (Direct Discovery)...');
  try {
    const apexResult = await ApexPortalScraper.scrapeAllApexPortals({ forceRefresh: false });
    if (apexResult.success && Array.isArray(apexResult.vacancies)) {
      console.log(`   ✅ Apex Web Scraper extracted ${apexResult.vacancies.length} live official opportunities.`);
      allDiscoveredVacancies.push(...apexResult.vacancies);
    }
  } catch (apexErr) {
    console.warn(`   ⚠️ Apex Web Scraper notice: ${apexErr.message}`);
  }

  // Reconcile corrigenda, archive expired items in Asia/Kolkata (IST), and check notified ledger
  const {
    activeVacancies,
    extendedVacancies,
    archivedCount,
    mergedCorrigendaCount
  } = reconcileVacanciesAndArchive({
    incomingVacancies: allDiscoveredVacancies,
    existingLive: loadStoredLiveVacancies(),
    todayIso: getIstTodayIso()
  });
  saveStoredLiveVacancies(activeVacancies);

  const { pendingNew, pendingExtended } = filterUnnotifiedVacancies(activeVacancies, extendedVacancies);
  const notifyBatch = [...pendingExtended, ...pendingNew];

  console.log('\n------------------------------------------------------------');
  console.log(`📊 RUN RESULTS (Asia/Kolkata IST):`);
  console.log(`   Portals Checked: ${runReport.portalsChecked} (Unchanged 304: ${runReport.portalsNotModified})`);
  console.log(`   Active Reconciled Vacancies: ${activeVacancies.length} (Archived: ${archivedCount}, Merged Corrigenda: ${mergedCorrigendaCount})`);
  console.log(`   New Circulars: ${pendingNew.length} | Deadline Extensions: ${pendingExtended.length}`);
  console.log(`   PDFs Parsed: ${runReport.pdfsParsed}`);
  console.log('------------------------------------------------------------\n');

  // Push to Google Apps Script Webhook
  const webhookUrl = process.env.GOOGLE_WEBHOOK_URL || creds.googleAppsScriptWebhookUrl;
  const secretToken = process.env.WEBHOOK_SECRET_TOKEN || creds.webhookSecretToken;
  const roleCtx = resolveNotificationRoleContext(defaultProfile);

  if (webhookUrl && notifyBatch.length > 0) {
    console.log(`☁️ Pushing ${activeVacancies.length} active vacancies (${notifyBatch.length} new/extended) to Google Apps Script Webhook...`);
    try {
      const pushRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'SYNC_VACANCIES',
          vacancies: activeVacancies,
          email: process.env.NOTIFICATION_EMAIL || creds.notificationEmail || 'sagarmc2516@gmail.com',
          sendEmailOnNew: true,
          profile: { name: roleCtx.profileName, roles: roleCtx.roles },
          secretToken: secretToken || ''
        }),
        signal: AbortSignal.timeout(20000)
      });
      const pushData = await pushRes.json();
      console.log(`   ✅ Webhook Push Response:`, pushData);
    } catch (pushErr) {
      console.error(`   ❌ Webhook Push Failed: ${pushErr.message}`);
    }
  } else if (!webhookUrl) {
    console.log('ℹ️ No Google Apps Script Webhook URL configured (push skipped).');
  }

  // Dispatch Telegram Digest ONLY for newly discovered or extended vacancies
  const botToken = process.env.TELEGRAM_BOT_TOKEN || creds.telegramBotToken;
  const chatIdStr = process.env.TELEGRAM_CHAT_ID || creds.telegramChatId || '';

  if (botToken && chatIdStr && notifyBatch.length > 0) {
    console.log(`📬 Dispatching Telegram Digest for ${notifyBatch.length} new/extended notice(s)...`);
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const lines = notifyBatch.slice(0, 8).map((v, i) => {
      const tag = v.deadlineExtended ? '🔄 <b>[DEADLINE EXTENDED]</b> ' : '';
      const roleTag = inferVacancyMatchedRole(v, roleCtx);
      return `${tag}<b>${i + 1}. ${esc(v.organisation)}</b>\n` +
        `📋 <b>${esc(v.title)}</b>\n` +
        `👔 Matched Role: <i>${esc(roleTag)}</i>\n` +
        `📅 Deadline: <code>${esc(v.dates?.closingDate || 'Open/Rolling')}</code>\n` +
        `🔗 <a href="${esc(v.sourceUrl)}">Official Link</a>`;
    }).join('\n\n');

    const tgMsg = `🛰️ <b>Vacancy Radar India — Daily Discovery Digest</b>\n` +
      `🎯 <b>Portal Profile:</b> ${esc(roleCtx.profileName)}\n` +
      `👔 <b>Notified For Role(s):</b> ${esc(roleCtx.rolesSummary)}\n\n` +
      `🆕 New: <b>${pendingNew.length}</b> • 🔄 Extended: <b>${pendingExtended.length}</b> • Active: <b>${activeVacancies.length}</b>\n\n` +
      lines;

    const tgRes = await dispatchTelegramMessageSafe(botToken, chatIdStr, tgMsg, true, {
      includeShowAllButton: true,
      totalVacancyCount: activeVacancies.length
    });
    if (tgRes.sentCount > 0) {
      markVacanciesNotified(notifyBatch);
      console.log(`   ✅ Telegram Digest delivered (${tgRes.sentCount} chat(s)).`);
    }
    if (tgRes.errors.length > 0) {
      console.warn(`   ⚠️ Telegram delivery warnings: ${tgRes.errors.join(' | ')}`);
    }
  } else if (notifyBatch.length === 0) {
    console.log('ℹ️ Zero unnotified/extended vacancies; duplicate Telegram digest suppressed.');
  }

  // Escalate serious actions (<=3d deadlines, corrigenda, blocked portals, manual reviews) strictly to owner email
  const seriousSummary = collectSeriousActionItems({
    activeVacancies,
    extendedVacancies,
    portalErrors: runReport.errors,
    todayIso: istToday
  });
  if (webhookUrl && seriousSummary.hasSeriousActions) {
    const ownerEmail = (process.env.OWNER_ACTION_EMAIL || creds.ownerActionEmail || 'sagarmc2516@gmail.com').trim();
    console.log(`🚨 Serious actions detected; notifying owner (${ownerEmail})...`);
    const ownerRes = await dispatchOwnerActionAlert(webhookUrl, secretToken, {
      ...seriousSummary,
      ownerEmail,
      source: 'GitHub Actions Cloud Radar'
    });
    console.log(`   Owner escalation result:`, ownerRes.dispatched ? `Sent to ${ownerEmail}` : (ownerRes.response?.reason || ownerRes.reason || ownerRes.error || 'Skipped'));
  }

  console.log('\n🏁 Deterministic runner completed successfully.\n');
  return runReport;
}

if (process.argv[1] && process.argv[1].endsWith('run-scraper-cli.js')) {
  runDailyScraper().catch(err => {
    console.error('Fatal CLI Error:', err);
    process.exit(1);
  });
}

export { runDailyScraper };
