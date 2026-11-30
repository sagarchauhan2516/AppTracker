import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import {
  assertSafeExternalUrl,
  isPrivateOrReservedIp,
  getIstTodayIso,
  normalizeAdvtNumber,
  reconcileVacanciesAndArchive,
  filterUnnotifiedVacancies,
  markVacanciesNotified,
  EXPIRED_VACANCIES_FILE,
  NOTIFIED_LEDGER_FILE
} from '../server/context.js';
import { parseIndianDate, parseJobDates } from '../server/routes/searchRoutes.js';
import { verifyDateEvidenceSpan } from '../server/routes/aiRoutes.js';
import { handlePdfRoutes } from '../server/routes/pdfRoutes.js';
import { handleAiRoutes } from '../server/routes/aiRoutes.js';
import { handleScraperRoutes } from '../server/routes/scraperRoutes.js';
import { Readable } from 'node:stream';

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

test('SSRF protection blocks private, loopback, metadata IPs and non-HTTP schemes', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.10.1.5'), true);
  assert.equal(isPrivateOrReservedIp('172.16.5.4'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.25'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

  for (const dangerous of [
    'http://127.0.0.1:3001/api/credentials',
    'http://localhost:3000/api/profiles',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/admin',
    'http://192.168.0.10/',
    'http://[::1]/secret',
    'file:///etc/passwd'
  ]) {
    await assert.rejects(() => assertSafeExternalUrl(dangerous, { skipDns: true }));
  }

  const okUrl = await assertSafeExternalUrl('https://www.cdac.in/index.aspx?id=current_jobs', { skipDns: true });
  assert.equal(okUrl.hostname, 'www.cdac.in');
});

test('SSRF guards return HTTP 400 across extract-pdf, diff-pages, extract-vacancy-from-url, and test-single', async () => {
  const r1 = createMockReqRes('POST', '/api/extract-pdf', { pdfUrl: 'http://169.254.169.254/latest/meta-data' });
  await handlePdfRoutes(r1.req, r1.res, '/api/extract-pdf');
  assert.equal(r1.getResult().statusCode, 400);
  assert.equal(r1.getResult().data.success, false);

  const r2 = createMockReqRes('POST', '/api/diff-pages', { portalUrl: 'http://127.0.0.1:3001/api/credentials' });
  await handlePdfRoutes(r2.req, r2.res, '/api/diff-pages');
  assert.equal(r2.getResult().statusCode, 400);
  assert.equal(r2.getResult().data.success, false);

  const r3 = createMockReqRes('POST', '/api/extract-vacancy-from-url', { url: 'http://192.168.1.1/router' });
  await handleAiRoutes(r3.req, r3.res, '/api/extract-vacancy-from-url');
  assert.equal(r3.getResult().statusCode, 400);
  assert.equal(r3.getResult().data.success, false);

  const r4 = createMockReqRes('POST', '/api/scrapers/test-single', { url: 'http://localhost:3001/api/credentials' });
  await handleScraperRoutes(r4.req, r4.res, '/api/scrapers/test-single');
  assert.equal(r4.getResult().statusCode, 400);
  assert.equal(r4.getResult().data.success, false);
});

test('getIstTodayIso computes Asia/Kolkata calendar date accurately across UTC midnight drift', () => {
  // 19:00 UTC is 00:30 IST the next day!
  const lateUtc = new Date('2026-11-25T19:00:00Z');
  assert.equal(getIstTodayIso(lateUtc), '2026-11-26');

  const earlyUtc = new Date('2026-11-25T10:00:00Z');
  assert.equal(getIstTodayIso(earlyUtc), '2026-11-25');
});

test('Indian date engine supports Hindi dates, milestone extraction, and separates age cut-offs from closing dates', () => {
  assert.equal(parseIndianDate('15 दिसंबर 2026'), '2026-12-15');
  assert.equal(parseIndianDate('२०/१२/२०२६'), '2026-12-20');

  const parsed = parseJobDates(
    'Scientist B Recruitment',
    'Starting Date: 01/12/2026. Upper Age Limit as on 01/07/2026: 35 yrs. Last Date for Fee Payment: 18/12/2026. Last Date of Submission: 21/12/2026 up to 23:59 hrs.'
  );
  assert.equal(parsed.registrationStart, '2026-12-01');
  assert.equal(parsed.ageCutOffDate, '2026-07-01');
  assert.equal(parsed.feeLastDate, '2026-12-18');
  assert.equal(parsed.closingDate, '2026-12-21');
  assert.equal(parsed.closingTime, '23:59 hrs');
});

test('Anti-hallucination verifier accepts grounded date spans and rejects fabricated dates', () => {
  const source = 'CSIR Recruitment Notice. Last date for online application is 21st December 2026.';
  const ok = verifyDateEvidenceSpan(source, '2026-12-21', 'Last date for online application is 21st December 2026');
  assert.equal(ok.verified, true);
  assert.ok(ok.confidence >= 0.85);

  const hallucinated = verifyDateEvidenceSpan(source, '2027-03-15', 'Extended till 15 March 2027');
  assert.equal(hallucinated.verified, false);
  assert.ok(hallucinated.confidence < 0.5);
});

test('Corrigendum parent-linking, expiry archival, and notified ledger suppress duplicates while allowing extensions', () => {
  const backupExpired = fs.existsSync(EXPIRED_VACANCIES_FILE) ? fs.readFileSync(EXPIRED_VACANCIES_FILE, 'utf8') : null;
  const backupLedger = fs.existsSync(NOTIFIED_LEDGER_FILE) ? fs.readFileSync(NOTIFIED_LEDGER_FILE, 'utf8') : null;

  try {
    assert.equal(normalizeAdvtNumber('Advt. No. CC/04/2026'), 'CC042026');

    const parent = {
      id: 'pg_cc_04_2026',
      organisation: 'POWERGRID',
      title: 'Trainee Engineer (Electronics)',
      advertisementNumber: 'CC/04/2026',
      dates: { closingDate: '2026-12-05' },
      sourceUrl: 'https://www.powergrid.in/notice.pdf'
    };
    const corrigendum = {
      id: 'pg_corr_04_2026',
      organisation: 'POWERGRID',
      title: 'Corrigendum: Date extended till 20/12/2026 for Trainee Engineer',
      advertisementNumber: 'Advt No. CC-04-2026',
      isCorrigendum: true,
      dates: { closingDate: '2026-12-20' },
      sourceUrl: 'https://www.powergrid.in/corrigendum.pdf'
    };
    const oldItem = {
      id: 'expired_test_1',
      organisation: 'Old PSU',
      title: 'Past Opening',
      dates: { closingDate: '2026-11-10' }
    };

    const res = reconcileVacanciesAndArchive({
      incomingVacancies: [corrigendum],
      existingLive: [parent, oldItem],
      todayIso: '2026-11-25'
    });

    assert.equal(res.mergedCorrigendaCount, 1);
    assert.equal(res.archivedCount >= 1, true);
    assert.equal(res.activeVacancies.length, 1);
    assert.equal(res.activeVacancies[0].dates.closingDate, '2026-12-20');
    assert.equal(res.activeVacancies[0].deadlineExtended, true);
    assert.equal(res.activeVacancies[0].versionHistory.length, 1);
    assert.equal(res.extendedVacancies.length, 1);

    // Test notified ledger suppression and re-notification on extension
    const testVac = { id: 'ledger_test_1', advertisementNumber: 'TEST/01/2026', dates: { closingDate: '2026-12-05' }, title: 'Test' };
    markVacanciesNotified([testVac]);

    const secondPass = filterUnnotifiedVacancies([testVac], []);
    assert.equal(secondPass.pendingNew.length, 0);

    const extendedVac = { ...testVac, dates: { closingDate: '2026-12-22' } };
    const extPass = filterUnnotifiedVacancies([extendedVac], [extendedVac]);
    assert.equal(extPass.pendingExtended.length, 1);
  } finally {
    if (backupExpired !== null) fs.writeFileSync(EXPIRED_VACANCIES_FILE, backupExpired, 'utf8');
    else if (fs.existsSync(EXPIRED_VACANCIES_FILE)) fs.unlinkSync(EXPIRED_VACANCIES_FILE);

    if (backupLedger !== null) fs.writeFileSync(NOTIFIED_LEDGER_FILE, backupLedger, 'utf8');
    else if (fs.existsSync(NOTIFIED_LEDGER_FILE)) fs.unlinkSync(NOTIFIED_LEDGER_FILE);
  }
});
