/**
 * Vacancy Radar India - Scraper API Routes
 * Exposes endpoints for triggering apex web scrapers, monitoring scraper health,
 * and test-scraping individual government portals.
 */

import fs from 'fs';
import path from 'path';
import {
  ROOT_DIR,
  sendJson,
  readRequestBody,
  checkRateLimit,
  loadStoredProfiles,
  loadStoredLiveVacancies,
  saveStoredLiveVacancies,
  assertSafeExternalUrl,
  safeFetchExternal,
  saveLearnedSource,
  reconcileVacanciesAndArchive,
  auditAggregatorCoverage
} from '../context.js';
import {
  ApexPortalScraper,
  MONITORED_APEX_SCRAPERS,
  isNonVacancyOrClosedNotice,
  isVacancyDateExpired,
  extractAdvertisementNumber
} from '../scrapers/apexPortalScraper.js';
import { parseJobDates } from './searchRoutes.js';

export async function handleScraperRoutes(req, res, reqPath) {
  // 1a. Get Cached Live Apex Vacancies (always reconciled against IST expiry)
  if (reqPath === '/api/scrapers/live-vacancies' && req.method === 'GET') {
    try {
      let raw = loadStoredLiveVacancies();
      if (!Array.isArray(raw) || raw.length === 0) {
        const scrapeRes = await ApexPortalScraper.scrapeAllApexPortals({ forceRefresh: false });
        raw = scrapeRes.vacancies || [];
      }
      const { activeVacancies, archivedCount } = reconcileVacanciesAndArchive({
        incomingVacancies: [],
        existingLive: raw
      });
      if (archivedCount > 0 || activeVacancies.length !== raw.length) {
        saveStoredLiveVacancies(activeVacancies);
      }
      sendJson(res, 200, {
        success: true,
        count: activeVacancies.length,
        archivedCount,
        vacancies: activeVacancies,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 1. List Monitored Apex Scrapers & Status
  if (reqPath === '/api/scrapers/list' && req.method === 'GET') {
    try {
      const list = MONITORED_APEX_SCRAPERS.map(s => ({
        id: s.id,
        name: s.name,
        shortName: s.shortName,
        domain: s.domain,
        portalUrl: s.portalUrl,
        category: s.category,
        description: s.description,
        enabled: s.enabled,
        status: 'READY'
      }));

      sendJson(res, 200, {
        success: true,
        count: list.length,
        scrapers: list,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2. Run Apex Web Scrapers (Batch or Targeted)
  if (reqPath === '/api/scrapers/run' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:scrapers-run`;
    if (!checkRateLimit(clientKey, 25, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for web scrapers. Please wait a minute.' });
      return true;
    }

    try {
      const body = await readRequestBody(req);
      let targetDomains = body.targetDomains || [];

      // If no target domains provided, extract from active user profile on disk if available
      if (targetDomains.length === 0) {
        try {
          const profiles = loadStoredProfiles();
          const activeProf = profiles.find(p => p.isActive) || profiles[0];
          if (activeProf?.targetFocus?.enabled && Array.isArray(activeProf.targetFocus.targetDomains)) {
            targetDomains = activeProf.targetFocus.targetDomains;
          }
        } catch (_) {}
      }

      const scrapeResult = await ApexPortalScraper.scrapeAllApexPortals({
        targetDomains,
        forceRefresh: !!body.forceRefresh,
        profileKeywords: body.profileKeywords || []
      });

      sendJson(res, 200, scrapeResult);
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 3. Test-Scrape Single Portal On-Demand
  if (reqPath === '/api/scrapers/test-single' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:scraper-test`;
    if (!checkRateLimit(clientKey, 30, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for test scraping. Please wait a minute.' });
      return true;
    }

    try {
      const body = await readRequestBody(req);
      const portalTarget = (body.portalId || body.domain || body.url || '').trim();

      if (!portalTarget) {
        sendJson(res, 400, { success: false, error: 'Portal target (id, domain, or url) is required.' });
        return true;
      }

      // SSRF protection whenever candidate submits a domain or URL instead of a known portal ID
      const isKnownId = MONITORED_APEX_SCRAPERS.some(s => s.id === portalTarget.toLowerCase() || s.shortName.toLowerCase() === portalTarget.toLowerCase());
      if (!isKnownId && (portalTarget.includes('://') || portalTarget.includes('.') || portalTarget.includes(':'))) {
        try {
          await assertSafeExternalUrl(portalTarget);
        } catch (secErr) {
          sendJson(res, 400, { success: false, error: secErr.message });
          return true;
        }
      }

      const result = await ApexPortalScraper.scrapeSinglePortal(portalTarget);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 4. Report a Missed Vacancy Diagnostic & Learning Endpoint
  if (reqPath === '/api/report-missed-vacancy' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:report-missed`;
    if (!checkRateLimit(clientKey, 20, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded. Please try again in a minute.' });
      return true;
    }
    try {
      const body = await readRequestBody(req);
      const rawUrl = (body.url || '').trim();
      if (!rawUrl) {
        sendJson(res, 400, { success: false, error: 'Vacancy URL is required.' });
        return true;
      }

      let fetched;
      try {
        fetched = await safeFetchExternal(rawUrl, {
          timeoutMs: 12000,
          maxBytes: 6 * 1024 * 1024,
          allowedContentTypes: ['text/html', 'application/xhtml+xml', 'application/pdf', 'text/plain', 'application/octet-stream'],
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VacancyRadarBot/1.0' }
        });
      } catch (secErr) {
        sendJson(res, 400, { success: false, error: secErr.message });
        return true;
      }

      const { response, finalUrl, contentType, buffer } = fetched;
      const parsed = new URL(finalUrl);
      const domain = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      const isCoveredPortal = MONITORED_APEX_SCRAPERS.some(s => domain === s.domain || domain.endsWith(`.${s.domain}`));

      let pageTitle = (body.title || '').trim();
      let textSnippet = '';
      if (response.ok && buffer.length > 0 && !contentType.includes('pdf')) {
        const html = buffer.toString('utf8');
        const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (!pageTitle && m) pageTitle = m[1].replace(/\s+/g, ' ').trim();
        textSnippet = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
      }

      const titleOrFallback = pageTitle || `Recruitment at ${domain}`;
      const filteredNonVacancy = isNonVacancyOrClosedNotice(titleOrFallback, finalUrl);
      const dates = parseJobDates(titleOrFallback, textSnippet, null);
      const dateExpiredOrUnparsed = isVacancyDateExpired(dates) || !dates.closingDate;
      const advtNo = extractAdvertisementNumber(`${titleOrFallback} ${textSnippet}`);

      let reasonCode = 'EXTRACTION_OK_READY_TO_ADD';
      let explanation = 'Notice parsed cleanly and appears active; ready to add to your portal.';
      if (!isCoveredPortal) {
        reasonCode = 'PORTAL_NOT_MONITORED';
        explanation = `Domain "${domain}" is not in the active scraper registry yet. Learned it for future sweeps.`;
      } else if (filteredNonVacancy) {
        reasonCode = 'FILTERED_AS_NON_VACANCY';
        explanation = `Title/URL matched non-vacancy filter heuristics ("${titleOrFallback.slice(0, 80)}").`;
      } else if (dateExpiredOrUnparsed) {
        reasonCode = 'EXPIRED_OR_DATE_PARSE_GAP';
        explanation = 'No active future closing date was detected on the page (check circular PDF directly).';
      }

      const learnedAdded = saveLearnedSource(domain, { url: finalUrl, organisation: body.organisation || domain.toUpperCase() });
      const logFile = path.join(ROOT_DIR, 'data', 'missed-vacancies-log.json');
      try {
        const existingLogs = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8') || '[]') : [];
        existingLogs.push({
          reportedAt: new Date().toISOString(),
          url: finalUrl,
          domain,
          title: titleOrFallback,
          reasonCode,
          notes: body.notes || ''
        });
        const dir = path.dirname(logFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(logFile, JSON.stringify(existingLogs.slice(-200), null, 2), 'utf8');
      } catch (_) {}

      sendJson(res, 200, {
        success: true,
        domain,
        reasonCode,
        explanation,
        learnedNewDomain: learnedAdded,
        extractedPreview: {
          title: titleOrFallback,
          organisation: body.organisation || domain.toUpperCase(),
          domain,
          sourceUrl: finalUrl,
          advertisementNumber: advtNo,
          dates
        }
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 5. Portal Poll Health & Zero-Run Alerts Endpoint
  if (reqPath === '/api/scrapers/health' && req.method === 'GET') {
    try {
      const pollFile = path.join(ROOT_DIR, 'data', 'portal-poll-state.json');
      const pollState = fs.existsSync(pollFile) ? JSON.parse(fs.readFileSync(pollFile, 'utf8') || '{}') : {};
      const portals = MONITORED_APEX_SCRAPERS.map(s => {
        const st = pollState[s.id] || {};
        const zeroRuns = st.consecutiveZeroRuns || 0;
        return {
          id: s.id,
          name: s.shortName,
          domain: s.domain,
          tier: s.tier || 'MEDIUM',
          lastCheckedAt: st.lastCheckedAt || null,
          lastSuccessAt: st.lastSuccessAt || null,
          lastCount: st.lastCount || 0,
          consecutiveZeroRuns: zeroRuns,
          zeroRunAlert: zeroRuns >= 3
        };
      });
      const alerts = portals.filter(p => p.zeroRunAlert);
      sendJson(res, 200, {
        success: true,
        totalPortals: portals.length,
        alertCount: alerts.length,
        alerts,
        portals
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 6. Aggregator Coverage Gap Audit Endpoint
  if (reqPath === '/api/scrapers/coverage-audit' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const body = req.method === 'POST' ? await readRequestBody(req) : {};
      let candidateLeads = Array.isArray(body.candidates) ? body.candidates : [];

      if (candidateLeads.length === 0) {
        try {
          const feedRes = await fetch('https://www.ncs.gov.in/rss/all-jobs.xml', {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(5000)
          });
          if (feedRes.ok) {
            const xml = await feedRes.text();
            for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
              const title = ((m[1].match(/<title[^>]*><!\[CDATA\[(.*?)\]\]><\/title>/i) || m[1].match(/<title[^>]*>(.*?)<\/title>/i) || [])[1] || '').trim();
              const link = ((m[1].match(/<link>([^<]+)<\/link>/i) || [])[1] || '').trim();
              if (title) candidateLeads.push({ title, domain: 'ncs.gov.in', sourceUrl: link });
              if (candidateLeads.length >= 25) break;
            }
          }
        } catch (_) {}
      }

      const activeLive = loadStoredLiveVacancies();
      const audit = auditAggregatorCoverage(candidateLeads, activeLive);
      sendJson(res, 200, {
        success: true,
        ...audit,
        auditedAt: new Date().toISOString()
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
