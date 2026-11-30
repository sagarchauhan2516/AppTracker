import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  ROOT_DIR,
  sendJson,
  readRequestBody,
  checkRateLimit,
  getPdfCache,
  savePdfCache,
  extractTextFromPdfBuffer,
  decryptCdacPayload,
  saveLearnedSource,
  safeFetchExternal
} from '../context.js';
import { GovernmentPdfParser } from '../../js/engine/pdfExtractionEngine.js';
import { PageDiffEngine } from '../../js/engine/pageDiffEngine.js';

export async function handlePdfRoutes(req, res, reqPath) {
  // Phase 3: Server-side PDF extraction & caching (SSRF hardened)
  if (reqPath === '/api/extract-pdf' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:extract-pdf`;
    if (!checkRateLimit(clientKey, 30, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for PDF processing. Please wait a minute.' });
      return true;
    }
    try {
      const body = await readRequestBody(req);
      const targetPdfUrl = (body.pdfUrl || '').trim();
      let buffer = null;

      if (body.base64) {
        buffer = Buffer.from(body.base64, 'base64');
        if (buffer.byteLength > 15 * 1024 * 1024) {
          sendJson(res, 400, { success: false, error: 'Base64 PDF exceeds 15 MB limit.' });
          return true;
        }
      } else if (targetPdfUrl) {
        let fetched;
        try {
          fetched = await safeFetchExternal(targetPdfUrl, {
            timeoutMs: 25000,
            maxBytes: 15 * 1024 * 1024,
            allowedContentTypes: ['application/pdf', 'application/octet-stream'],
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
              'Accept': 'application/pdf,*/*'
            }
          });
        } catch (secErr) {
          sendJson(res, 400, { success: false, error: secErr.message });
          return true;
        }

        const { response, buffer: fetchedBuf } = fetched;
        if (!response.ok) {
          sendJson(res, 200, {
            success: false,
            error: `Failed to download PDF notice: HTTP ${response.status} ${response.statusText}`
          });
          return true;
        }
        buffer = fetchedBuf;
      } else {
        sendJson(res, 400, { success: false, error: 'Either pdfUrl or base64 is required.' });
        return true;
      }

      if (!buffer || buffer.length === 0) {
        sendJson(res, 400, { success: false, error: 'Empty PDF buffer received.' });
        return true;
      }

      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const cached = getPdfCache(sha256);
      if (cached) {
        sendJson(res, 200, { success: true, cached: true, sha256, ...cached });
        return true;
      }

      const { text, numPages } = await extractTextFromPdfBuffer(buffer);
      const parsedMetadata = GovernmentPdfParser.parseNotificationText(text, targetPdfUrl);
      const multiPosts = GovernmentPdfParser.splitMultiPostNotification(text, parsedMetadata);

      const payloadToCache = {
        sha256,
        sourceUrl: targetPdfUrl,
        numPages,
        parsedAt: new Date().toISOString(),
        metadata: parsedMetadata,
        posts: multiPosts,
        textSnippet: text.slice(0, 800).replace(/\s+/g, ' ').trim()
      };
      savePdfCache(sha256, payloadToCache);

      sendJson(res, 200, {
        success: true,
        cached: false,
        ...payloadToCache
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Phase 3: Deterministic page-diff discovery (SSRF hardened)
  if (reqPath === '/api/diff-pages' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const portalUrl = (body.portalUrl || '').trim();
      if (!portalUrl) {
        sendJson(res, 400, { success: false, error: 'portalUrl is required.' });
        return true;
      }

      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      };
      if (body.lastETag) headers['If-None-Match'] = body.lastETag;
      if (body.lastModified) headers['If-Modified-Since'] = body.lastModified;

      const t0 = Date.now();
      let fetched;
      try {
        fetched = await safeFetchExternal(portalUrl, {
          timeoutMs: 18000,
          maxBytes: 6 * 1024 * 1024,
          allowedContentTypes: ['text/html', 'application/xhtml+xml', 'text/plain', 'application/xml', 'text/xml'],
          headers
        });
      } catch (secErr) {
        sendJson(res, 400, { success: false, error: secErr.message });
        return true;
      }

      const { response, finalUrl, buffer } = fetched;
      if (response.status === 304) {
        sendJson(res, 200, {
          success: true,
          portalUrl: finalUrl,
          notModified: true,
          latencyMs: Date.now() - t0,
          message: 'HTTP 304 Not Modified. No content changed since last crawl.'
        });
        return true;
      }

      if (!response.ok) {
        sendJson(res, 200, {
          success: false,
          portalUrl: finalUrl,
          status: response.status,
          error: `HTTP ${response.status}: ${response.statusText}`
        });
        return true;
      }

      const html = buffer.toString('utf8');
      const eTag = response.headers.get('etag') || '';
      const lastModified = response.headers.get('last-modified') || '';

      const noticeLinks = PageDiffEngine.extractNoticeLinks(html, finalUrl);
      const diffResult = PageDiffEngine.diffNotices(noticeLinks, body.previousSnapshot || {});

      sendJson(res, 200, {
        success: true,
        portalUrl: finalUrl,
        notModified: false,
        latencyMs: Date.now() - t0,
        eTag,
        lastModified,
        diffResult,
        totalLinksExtracted: noticeLinks.length,
        currentNotices: noticeLinks
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Phase 5: Feedback endpoint — updates persistent keyword relevance weights
  if (reqPath === '/api/feedback' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const { vacancyId, profileId = 'default', action, keywords = [] } = body;
      const weightsFile = path.join(ROOT_DIR, 'data', 'feedback-weights.json');
      let store = {};
      try {
        if (fs.existsSync(weightsFile)) {
          store = JSON.parse(fs.readFileSync(weightsFile, 'utf8') || '{}');
        }
      } catch (_) {}

      const profileWeights = store[profileId] || {};
      const delta = action === 'up' || action === 'RELEVANT' ? 3 : -4;
      for (const kw of (Array.isArray(keywords) ? keywords : [])) {
        const norm = String(kw || '').toLowerCase().trim();
        if (norm.length >= 3) {
          const prev = profileWeights[norm] || 0;
          profileWeights[norm] = Math.max(-12, Math.min(12, prev + delta));
        }
      }
      store[profileId] = profileWeights;
      const dir = path.dirname(weightsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(weightsFile, JSON.stringify(store, null, 2), 'utf8');

      sendJson(res, 200, {
        success: true,
        action,
        vacancyId,
        profileId,
        weights: profileWeights,
        message: `Feedback recorded (${action}); keyword weights updated.`
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // C-DAC Careers Apex Live Discovery
  if (reqPath === '/api/cdac/discover-live-vacancies' && req.method === 'POST') {
    try {
      const advtRes = await fetch('https://careers.cdac.in/advt-1', {
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      if (!advtRes.ok) {
        sendJson(res, 502, { success: false, error: 'Could not fetch C-DAC advertisements list.' });
        return true;
      }
      const advtBody = await advtRes.json();
      const advtList = decryptCdacPayload(advtBody.data) || [];

      const discoveredPosts = [];

      for (const advt of advtList) {
        if (!advt.job_id) continue;
        try {
          const postsRes = await fetch(`https://careers.cdac.in/advt/post_details/${advt.job_id}`, {
            headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(10000)
          });
          if (postsRes.ok) {
            const postsBody = await postsRes.json();
            const posts = decryptCdacPayload(postsBody.data) || [];
            posts.forEach(p => {
              const cleanSkills = (p.skill_set || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
              const cleanQual = (p.educational_qualification || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
              const closing = p.last_date_of_advt ? p.last_date_of_advt.slice(0, 10) : '';
              const isForensicsCyber = /forensic|cyber|vapt|security|reverse\s*engine|penetration|deepfake|malware/i.test(`${p.post_name} ${cleanSkills}`);

              discoveredPosts.push({
                id: `cdac_${p.post_id}`,
                canonicalId: `cdac_${p.post_id}`,
                title: p.post_name,
                organisation: 'Centre for Development of Advanced Computing (C-DAC)',
                domain: 'careers.cdac.in',
                sourceCategory: 'OFFICIAL_EMPLOYER',
                sector: 'Autonomous Govt Institution',
                advertisementNumber: p.advt_no || advt.advt_no || '',
                payScale: p.salary || '',
                totalPosts: parseInt(p.no_of_posts, 10) || 1,
                location: p.location || '',
                sourceUrl: `https://careers.cdac.in/post-details/${p.post_id}`,
                dates: {
                  closingDate: closing,
                  publishedDate: new Date().toISOString().slice(0, 10)
                },
                qualifications: cleanQual ? [cleanQual] : [],
                skills: cleanSkills,
                isForensicsCyber,
                verification: {
                  status: 'OFFICIALLY_VERIFIED',
                  sourceDomain: 'careers.cdac.in',
                  evidenceUrl: `https://careers.cdac.in/post-details/${p.post_id}`
                }
              });
            });
          }
        } catch (_) {}
      }

      saveLearnedSource('careers.cdac.in', {
        url: 'https://careers.cdac.in',
        organisation: 'Centre for Development of Advanced Computing (C-DAC)'
      });

      sendJson(res, 200, {
        success: true,
        count: discoveredPosts.length,
        cyberForensicsCount: discoveredPosts.filter(p => p.isForensicsCyber).length,
        vacancies: discoveredPosts
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
