import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  MONITORED_APEX_SCRAPERS,
  TIER_INTERVAL_MS,
  inferEmploymentType,
  isNonVacancyOrClosedNotice
} from '../server/scrapers/apexPortalScraper.js';
import { isLikelySpaShell } from '../server/scrapers/playwrightScraper.js';
import { GovernmentPdfParser } from '../js/engine/pdfExtractionEngine.js';
import { VerificationEngine } from '../js/engine/verificationEngine.js';
import { PageDiffEngine } from '../js/engine/pageDiffEngine.js';
import {
  parsePublicTelegramHtml,
  getHealthySearxngMirrors,
  markSearxngMirrorStatus
} from '../server/routes/searchRoutes.js';
import { handleScraperRoutes } from '../server/routes/scraperRoutes.js';

function createMockReqRes(method, reqPath, body = null) {
  const req = Readable.from(body ? [JSON.stringify(body)] : []);
  req.method = method;
  req.url = reqPath;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };

  let statusCode = 0;
  let raw = '';
  const res = {
    writeHead(code) { statusCode = code; },
    end(payload) { raw = payload || ''; }
  };
  return {
    req,
    res,
    getResult: () => ({ statusCode, data: raw ? JSON.parse(raw) : null })
  };
}

test('MONITORED_APEX_SCRAPERS covers central, forensics, PSU, banking, academic, and weekly tiers', () => {
  const domains = new Set(MONITORED_APEX_SCRAPERS.map(s => s.domain));
  for (const requiredDomain of [
    'cdac.in', 'nfsu.ac.in', 'dfs.nic.in', 'i4c.mha.gov.in', 'cbi.gov.in',
    'nia.gov.in', 'ntro.gov.in', 'ncrb.gov.in', 'nciipc.gov.in',
    'stpi.in', 'cdot.in', 'uidai.gov.in', 'npci.org.in',
    'barc.gov.in', 'npcilcareers.co.in', 'ecil.co.in', 'hal-india.co.in', 'bdl-india.in', 'careers.bhel.in',
    'ssc.gov.in', 'ibps.in', 'sbi.co.in', 'nabard.org', 'sebi.gov.in',
    'iitd.ac.in', 'iitb.ac.in', 'iitm.ac.in', 'iisc.ac.in',
    'ncs.gov.in', 'employmentnews.gov.in'
  ]) {
    assert.equal(domains.has(requiredDomain), true, `Missing expected domain: ${requiredDomain}`);
  }
  assert.ok(MONITORED_APEX_SCRAPERS.length >= 34);
  assert.equal(TIER_INTERVAL_MS.HIGH, 3 * 3600 * 1000);
  assert.equal(TIER_INTERVAL_MS.MEDIUM, 24 * 3600 * 1000);
  assert.equal(TIER_INTERVAL_MS.WEEKLY, 7 * 24 * 3600 * 1000);
});

test('inferEmploymentType and Hindi vocabulary recognition work across contract, fellowship, deputation, and Hindi titles', () => {
  assert.equal(inferEmploymentType('Walk-in Interview for Contractual Project Associate'), 'Contractual');
  assert.equal(inferEmploymentType('Junior Research Fellow (JRF) at IIT Bombay'), 'Fellowship / JRF-SRF');
  assert.equal(inferEmploymentType('Graduate Apprentice Trainee BEL'), 'Apprentice / Trainee');
  assert.equal(inferEmploymentType('Scientist C on Deputation basis'), 'Deputation');
  assert.equal(inferEmploymentType('Scientist B Regular Recruitment'), 'Permanent / Regular');

  // Hindi job titles should NOT be dropped as chrome
  assert.equal(isNonVacancyOrClosedNotice('प्रोजेक्ट इंजीनियर संविदा भर्ती विज्ञापन 2026', 'https://cdac.in/hindi.pdf'), false);

  const html = '<a href="/docs/bharti-2026.pdf">प्रोजेक्ट एसोसिएट भर्ती विज्ञापन</a><a href="/jrf-notice.pdf">JRF Walk-in Fellowship</a>';
  const links = PageDiffEngine.extractNoticeLinks(html, 'https://iitd.ac.in');
  assert.equal(links.length, 2);
});

test('GovernmentPdfParser.splitMultiPostNotification splits multi-post PDF circulars into per-post records', () => {
  const samplePdf = `
Advt No. UPSC/SPL/2026/05
1. Senior Scientific Officer (Cyber Forensics)
Total Posts: 4 | Pay Level 10 | Maximum Age: 35 years
Essential Qualification: Master Degree / B.Tech in Computer Science or Digital Forensics with 2 years experience.

2. Junior Research Fellow (Information Security)
Vacancies: 6 | Consolidated Rs. 42,000 p.m.
Qualification: B.E. / B.Tech in Computer Engineering or MCA with GATE.

General Instructions to Candidates
How to apply online on portal.
`;
  const posts = GovernmentPdfParser.splitMultiPostNotification(samplePdf, { advertisementNumber: 'UPSC/SPL/2026/05' });
  assert.equal(posts.length, 2);
  assert.match(posts[0].postName, /Senior Scientific Officer/i);
  assert.equal(posts[0].numberOfPosts, 4);
  assert.equal(posts[0].ageLimit?.maxAge, 35);
  assert.match(posts[1].postName, /Junior Research Fellow/i);
  assert.equal(posts[1].numberOfPosts, 6);
});

test('VerificationEngine.detectScamSignals flags look-alike domains and fee/WhatsApp traps and blocks official badge', () => {
  const scamVacancy = {
    id: 'scam-test-1',
    title: 'Urgent DRDO Direct Joining Without Exam',
    organisation: 'DRDO Recruit',
    domain: 'drdo-jobs.com',
    sourceUrl: 'https://drdo-jobs.com/apply',
    extractedSnippet: 'Send resume on WhatsApp for direct joining and pay refundable security deposit to hr@gmail.com.',
    dates: { closingDate: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10) },
    verification: {
      sourceDomain: 'drdo-jobs.com',
      officialNoticePdfUrl: 'https://drdo-jobs.com/notice.pdf'
    }
  };
  const audit = VerificationEngine.auditVacancy(scamVacancy);
  assert.equal(audit.scamRisk, 'HIGH');
  assert.ok(audit.scamWarnings.length >= 2);
  assert.equal(audit.status, 'VERIFICATION_FAILED');
});

test('Public Telegram t.me/s/ parser tags leads UNVERIFIED_LEAD and SearXNG mirror pruner skips unhealthy mirrors', () => {
  const sampleTgHtml = `
    <div class="tgme_widget_message_wrap">
      <div class="tgme_widget_message_text">STPI Recruitment 2026 for Member Technical Support Engineer. Apply online before 15 Dec 2026 at https://www.stpi.in/en/careers</div>
      <a href="https://www.stpi.in/en/careers">Official</a>
      <time datetime="2026-11-30T09:00:00+00:00"></time>
    </div>
  `;
  const leads = parsePublicTelegramHtml(sampleTgHtml, 'govt_tech_alerts');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].verification.status, 'UNVERIFIED_LEAD');
  assert.equal(leads[0].domain, 'stpi.in');

  const mirrors = ['https://bad-mirror.example', 'https://good-mirror.example'];
  markSearxngMirrorStatus('https://bad-mirror.example', false);
  const healthy = getHealthySearxngMirrors(mirrors);
  assert.deepEqual(healthy, ['https://good-mirror.example']);
});

test('Playwright SPA shell heuristic and /api/report-missed-vacancy SSRF protection behave safely', async () => {
  assert.equal(isLikelySpaShell('<!doctype html><html><body><div id="root"></div><script src="app.js"></script></body></html>'), true);
  assert.equal(isLikelySpaShell('<html><body>' + '<a href="/p1">Job 1</a>'.repeat(8) + '<div class="content">' + 'x'.repeat(500) + '</div></body></html>'), false);

  const mock = createMockReqRes('POST', '/api/report-missed-vacancy', { url: 'http://127.0.0.1:3001/api/credentials' });
  await handleScraperRoutes(mock.req, mock.res, '/api/report-missed-vacancy');
  assert.equal(mock.getResult().statusCode, 400);
  assert.equal(mock.getResult().data.success, false);
});
