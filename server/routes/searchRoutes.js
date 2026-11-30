import {
  sendJson,
  readRequestBody,
  checkRateLimit,
  loadStoredCredentials,
  saveStoredCredentials,
  PUBLIC_SEARXNG_MIRRORS,
  getIstTodayIso
} from '../context.js';

const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  'जनवरी': 1, 'फ़रवरी': 2, 'फरवरी': 2, 'मार्च': 3, 'अप्रैल': 4, 'मई': 5,
  'जून': 6, 'जुलाई': 7, 'अगस्त': 8, 'सितंबर': 9, 'सितम्बर': 9,
  'अक्टूबर': 10, 'नवंबर': 11, 'नवम्बर': 11, 'दिसंबर': 12, 'दिसम्बर': 12
};

function normalizeHindiDigits(str) {
  return String(str || '').replace(/[\u0966-\u096F]/g, d => String(d.charCodeAt(0) - 0x0966));
}

export function parseIndianDate(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const s = normalizeHindiDigits(raw).trim();

  // 1. YYYY-MM-DD / YYYY/MM/DD
  let m = s.match(/\b(20[1-3]\d)[-\/\.](\d{1,2})[-\/\.](\d{1,2})\b/);
  if (m) {
    const y = parseInt(m[1], 10), mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 2. DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (Indian convention: day first!)
  m = s.match(/\b(\d{1,2})[-\/\.](\d{1,2})[-\/\.](\d{2,4})\b/);
  if (m) {
    let d = parseInt(m[1], 10), mo = parseInt(m[2], 10), y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2015 && y <= 2035) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 3. DD Month YYYY or DD-MMM-YYYY (English + Hindi months, e.g. "21st December 2026" or "15 दिसंबर 2026")
  m = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s\-\/,]+([A-Za-z\u0900-\u097F]{2,14})[\s\-\/,]+(20[1-3]\d)/i);
  if (m) {
    const d = parseInt(m[1], 10), mo = MONTH_MAP[m[2].toLowerCase()], y = parseInt(m[3], 10);
    if (mo && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 4. Month DD, YYYY (e.g. "June 14, 2026")
  m = s.match(/\b([A-Za-z]{3,9})[\s\.]+(\d{1,2})(?:st|nd|rd|th)?[\s,]+(20[1-3]\d)\b/i);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()], d = parseInt(m[2], 10), y = parseInt(m[3], 10);
    if (mo && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return '';
}

export function parseJobDates(title, snippet, pubDateStr, options = {}) {
  const text = normalizeHindiDigits(`${title || ''} ${snippet || ''}`).replace(/\s+/g, ' ');

  // Extract explicit milestone dates before stripping age/revision cutoffs from deadline search
  const extractMilestoneDate = (regex) => {
    const m = text.match(regex);
    return m && m[1] ? parseIndianDate(m[1]) : '';
  };
  const ageCutOffDate = extractMilestoneDate(/(?:upper\s+age(?:\s+limit)?|age|crucial\s+date|eligibility)\s+(?:limit\s+)?(?:as\s+on|reckoned\s+as\s+on)\s*[:–—\-]*\s*([^\)\n\r;]{4,35})/i);
  const registrationStart = extractMilestoneDate(/(?:starting\s*date|commencement\s*of\s*online|opening\s*date|registration\s*opens|apply\s*from)\s*[:–—\-]*\s*([^\)\n\r;]{4,35})/i);
  const feeLastDate = extractMilestoneDate(/(?:last\s*date\s*(?:for|of)\s*(?:fee|payment)|fee\s*payment\s*last\s*date)\s*[:–—\-]*\s*([^\)\n\r;]{4,35})/i);
  const hardCopyDate = extractMilestoneDate(/(?:hard\s*copy|receipt\s*of\s*printed\s*application|speed\s*post[^\.\n]{0,20}by)\s*[:–—\-]*\s*([^\)\n\r;]{4,35})/i);
  const walkInDate = extractMilestoneDate(/(?:walk[\s\-]*in[\s\-]*(?:interview|selection)(?:\s*date|\s*scheduled)?(?:\s*on)?)\s*[:–—\-]*\s*([^\)\n\r;]{4,35})/i);
  const timeMatch = text.match(/(?:up\s*to|upto|till|by)\s+(\d{1,2}[:.]\d{2}\s*(?:hrs?|hours|p\.?m\.?|a\.?m\.?)?)/i);
  const closingTime = timeMatch ? timeMatch[1].trim() : '';

  // Strip age/experience/salary revision cut-off phrases so they are not mistaken for closing deadlines
  const cleanedTextForDates = text
    .replace(/(?:due\s+for\s+revision\s+w\.?e\.?f\.?|revision\s+w\.?e\.?f\.?|upper\s+age\s+limit\s+(?:as\s+on)?|age\s+as\s+on|experience\s+as\s+on|crucial\s+date|issued\s+on\s+or\s+after|valid\s+till\s+\d+\s+years)[^\)\.\n;]{0,45}/gi, ' ');

  let publishedAt = '';
  try {
    if (pubDateStr) {
      const indianPub = parseIndianDate(String(pubDateStr));
      if (indianPub) {
        publishedAt = indianPub;
      } else {
        const d = new Date(pubDateStr);
        if (!isNaN(d.getTime())) {
          publishedAt = getIstTodayIso(d);
        }
      }
    }
  } catch (_) {}

  // Check explicit updated/dated markers in header text if pubDateStr wasn't supplied
  if (!publishedAt) {
    const pubMarkers = [
      /(?:last\s*updated|uploaded\s*on|published(?:\s*on)?|dated|advt[^\.]{0,40}\bdate)\s*[:–—]*\s*([^\)\n\r;]{6,32})/i
    ];
    for (const pm of pubMarkers) {
      const m = cleanedTextForDates.match(pm);
      if (m && m[1]) {
        const parsed = parseIndianDate(m[1]);
        if (parsed) {
          publishedAt = parsed;
          break;
        }
      }
    }
  }

  // Extract explicit deadline / interview date markers (including Hindi अंतिम तिथि / वॉक-इन)
  let closingDate = '';
  const deadlinePatterns = [
    /(?:last\s*date(?:\s+(?:for|of)\s+(?:receipt|submission|online|application|applying)[^:–—\d]{0,35})?|closing\s*date|apply\s*(?:on\s*or\s*)?before|deadline(?:\s+for\s+application\s+submission)?|end\s*date|extended\s*till|valid\s*till|on\s*or\s*before|walk[\s\-]*in[\s\-]*interview\s*date|intervie[w]?\s*date|scheduled\s*(?:for|on)|अंतिम\s*तिथि|आवेदन\s*की\s*अंतिम|upto|till)\s*[:–—\(\-,]*\s*((?:(?!\.\s|\b(?:last\s*date|closing\s*date|walk[\s\-]*in)\b)[^\)\n\r;]){4,55})/gi
  ];

  const candidateClosings = [];
  for (const pat of deadlinePatterns) {
    for (const match of cleanedTextForDates.matchAll(pat)) {
      const fragment = match[1] || '';
      const rangeSplit = fragment.split(/\bto\b/i);
      const targetPart = rangeSplit.length > 1 ? rangeSplit[rangeSplit.length - 1] : fragment;
      const parsed = parseIndianDate(targetPart) || parseIndianDate(fragment);
      if (parsed) candidateClosings.push(parsed);
    }
  }

  if (candidateClosings.length > 0) {
    candidateClosings.sort();
    closingDate = candidateClosings[candidateClosings.length - 1];
  } else if (walkInDate) {
    closingDate = walkInDate;
  }

  const isRolling = /\b(rolling\s*advertisement|throughout\s*the\s*year|adjunct\s*(?:engineer|scientist)|continuous\s*intake|open\s*until\s*filled)\b/i.test(text);
  let isArchived = false;

  const todayIso = getIstTodayIso();
  const istTodayMs = Date.parse(`${todayIso}T00:00:00+05:30`);
  const currentIstYear = parseInt(todayIso.slice(0, 4), 10);

  // Check if all referenced dates/years in the text are older than 35 days without a later closing date
  if (!closingDate && !isRolling) {
    const allDates = [];
    const dateTokenRe = /\b(\d{1,2}[-\/\.]\d{1,2}[-\/\.]20[1-3]\d|\d{1,2}(?:st|nd|rd|th)?[\s\-,]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s\-,]+20[1-3]\d|20[1-3]\d[-\/\.]\d{1,2}[-\/\.]\d{1,2})\b/gi;
    for (const dm of cleanedTextForDates.slice(0, 1500).matchAll(dateTokenRe)) {
      const p = parseIndianDate(dm[1]);
      if (p) allDates.push(p);
    }
    if (allDates.length > 0) {
      allDates.sort();
      const latestMentioned = allDates[allDates.length - 1];
      const latestMs = Date.parse(`${latestMentioned}T00:00:00+05:30`);
      const daysOld = (istTodayMs - latestMs) / 86400000;
      if (daysOld > 35) {
        if (!publishedAt) publishedAt = latestMentioned;
        closingDate = latestMentioned;
        isArchived = true;
      } else if (!publishedAt) {
        publishedAt = latestMentioned;
      }
    } else {
      const years = (cleanedTextForDates.match(/\b(20[1-2]\d)\b/g) || []).map(Number);
      if (years.length > 0 && Math.max(...years) < currentIstYear) {
        const latestYr = Math.max(...years);
        closingDate = `${latestYr}-12-31`;
        if (!publishedAt) publishedAt = `${latestYr}-12-01`;
        isArchived = true;
      }
    }
  }

  if (!closingDate && !isRolling && options.estimateFromFreshPubDate && pubDateStr && publishedAt) {
    const pubMs = Date.parse(`${publishedAt}T00:00:00+05:30`);
    if (!isNaN(pubMs) && (istTodayMs - pubMs) <= 21 * 86400000) {
      const estClose = new Date(pubMs + 28 * 86400000);
      closingDate = getIstTodayIso(estClose);
    } else if (!isNaN(pubMs) && (istTodayMs - pubMs) > 35 * 86400000) {
      closingDate = publishedAt;
      isArchived = true;
    }
  }

  if (!publishedAt || (!isArchived && publishedAt > todayIso)) {
    publishedAt = todayIso;
  }

  return {
    publishedAt,
    closingDate,
    closingTime,
    registrationStart,
    feeLastDate,
    hardCopyDate,
    walkInDate,
    ageCutOffDate,
    isRolling,
    isArchived
  };
}

// Tracks broken or HTML-only SearXNG public mirrors so queries skip failing endpoints cleanly
const searxngMirrorFailures = new Map();
const SEARXNG_COOLDOWN_MS = 30 * 60 * 1000;

export function getHealthySearxngMirrors(mirrors = []) {
  const now = Date.now();
  return mirrors.filter(m => {
    const rec = searxngMirrorFailures.get(m);
    return !rec || rec.cooldownUntil <= now;
  });
}

export function markSearxngMirrorStatus(mirror, isHealthy) {
  if (isHealthy) {
    searxngMirrorFailures.delete(mirror);
    return;
  }
  const prev = searxngMirrorFailures.get(mirror) || { failures: 0, cooldownUntil: 0 };
  const failures = prev.failures + 1;
  searxngMirrorFailures.set(mirror, {
    failures,
    cooldownUntil: Date.now() + SEARXNG_COOLDOWN_MS
  });
}

/**
 * Parses public Telegram channel web preview (t.me/s/<channel>) strictly as unverified lead nominations.
 */
export function parsePublicTelegramHtml(html = '', channelHandle = 'public_channel') {
  if (!html || typeof html !== 'string') return [];
  const leads = [];
  const blocks = [...html.matchAll(/<div[^>]+class=["'][^"']*tgme_widget_message_wrap[^"']*["'][^>]*>([\s\S]*?)(?=<div[^>]+class=["'][^"']*tgme_widget_message_wrap|$)/gi)];
  for (const b of blocks.slice(-15)) {
    const chunk = b[1];
    const msgMatch = chunk.match(/<div[^>]+class=["'][^"']*tgme_widget_message_text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    if (!msgMatch) continue;
    const text = msgMatch[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!text || !/(?:recruitment|vacancy|vacancies|advt|walk[\s\-]?in|apply|hiring|fellow|project\s*engineer|scientist)/i.test(text)) continue;

    const links = [...chunk.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)]
      .map(m => m[1])
      .filter(u => !/t\.me\//i.test(u) && !/telegram\.org/i.test(u));
    const officialUrl = links.find(u => /\.(?:gov|nic|ac|res)\.in\b/i.test(u)) || links[0] || `https://t.me/s/${channelHandle}`;
    const pdfUrl = links.find(u => /\.pdf(?:[\?#]|$)/i.test(u)) || '';
    const timeMatch = chunk.match(/datetime=["']([^"']+)["']/i);
    const pubDate = timeMatch ? timeMatch[1] : null;
    const title = text.split(/[.\n|]/)[0].trim().slice(0, 110);
    let domain = 't.me';
    try { domain = new URL(officialUrl).hostname.replace(/^www\./i, ''); } catch (_) {}

    leads.push({
      title: title || `Telegram Lead (${channelHandle})`,
      organisation: domain !== 't.me' ? domain.toUpperCase() : `Telegram @${channelHandle}`,
      domain,
      sourceCategory: 'THIRD_PARTY_PORTAL',
      sourceUrl: officialUrl,
      evidenceUrl: officialUrl,
      officialNoticePdfUrl: pdfUrl,
      extractedSnippet: text.slice(0, 280),
      dates: parseJobDates(title, text, pubDate, { estimateFromFreshPubDate: true }),
      verification: {
        status: 'UNVERIFIED_LEAD',
        sourceDomain: domain,
        officialNoticePdfUrl: pdfUrl,
        evidenceUrl: officialUrl
      },
      isLiveDiscovered: true
    });
  }
  return leads;
}

export async function handleSearchRoutes(req, res, reqPath) {
  // 1. Google Apps Script Webhook Ping / Test
  if (reqPath === '/api/test-webhook' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const targetUrl = (body.url || '').trim();
      if (!targetUrl) {
        sendJson(res, 400, { success: false, error: 'Webhook URL is required.' });
        return true;
      }

      const secretToken = (body.secretToken || loadStoredCredentials().webhookSecretToken || '').trim();
      const pingPayload = { action: 'PING', timestamp: new Date().toISOString() };
      if (secretToken) pingPayload.secretToken = secretToken;

      const t0 = Date.now();
      let response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(pingPayload),
        signal: AbortSignal.timeout(12000)
      });

      if (!response.ok && response.status !== 302) {
        response = await fetch(targetUrl + (targetUrl.includes('?') ? '&' : '?') + 'action=ping', {
          method: 'GET',
          signal: AbortSignal.timeout(12000)
        });
      }

      const latencyMs = Date.now() - t0;
      const text = await response.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) { parsed = text; }

      if (response.ok) {
        saveStoredCredentials({ googleAppsScriptWebhookUrl: targetUrl });
      }

      sendJson(res, 200, {
        success: response.ok,
        status: response.status,
        statusText: response.statusText,
        latencyMs,
        data: parsed,
        message: response.ok ? 'Google Apps Script Webhook is active and responding!' : `Server returned HTTP ${response.status}`
      });
    } catch (err) {
      sendJson(res, 500, {
        success: false,
        error: err.message || 'Failed to connect to Google Apps Script Webhook.'
      });
    }
    return true;
  }

  // 2. Google Custom Search API Live Validation
  if (reqPath === '/api/test-google' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const apiKey = (body.apiKey || '').trim();
      const cx = (body.cx || '').trim();

      if (!apiKey) {
        sendJson(res, 400, { success: false, message: 'Google API Key is required.' });
        return true;
      }
      if (!cx) {
        sendJson(res, 400, { success: false, message: 'Search Engine ID (CX) is required.' });
        return true;
      }

      const googleUrl = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(apiKey)}&cx=${encodeURIComponent(cx)}&q=${encodeURIComponent('Forensics recruitment 2026')}`;
      const response = await fetch(googleUrl, { signal: AbortSignal.timeout(12000) });
      const data = await response.json();

      if (response.ok) {
        sendJson(res, 200, {
          success: true,
          status: 200,
          totalResults: data.searchInformation?.totalResults || '0',
          itemsFound: data.items ? data.items.length : 0,
          sampleTitle: data.items?.[0]?.title || 'Recruitment notice',
          message: `Google Custom Search verified! (${data.items?.length || 0} sample results retrieved)`
        });
        return true;
      }

      const errObj = data.error || {};
      const errMsg = errObj.message || 'Google API returned error';
      const isClosedToNewProjects = errMsg.includes('does not have the access to Custom Search JSON API');
      const isNotEnabled = errMsg.includes('Custom Search JSON API') || errObj.code === 403;

      sendJson(res, 200, {
        success: false,
        status: errObj.code || response.status,
        errorType: isClosedToNewProjects ? 'API_CLOSED_TO_NEW_PROJECTS' : (isNotEnabled ? 'API_NOT_ENABLED' : 'CONFIG_ERROR'),
        message: isClosedToNewProjects
          ? 'Google has officially closed the Custom Search JSON API to new projects and customers. Even though the API toggle is enabled in Google Cloud Console, Google no longer allows new project sign-ups.'
          : errMsg,
        solution: 'Use your connected SerpApi (250 searches/month free, no card needed) and Direct RSS Feeds. The engine automatically routes searches to SerpApi without any cost.',
        enableUrl: 'https://console.cloud.google.com/apis/library/customsearch.googleapis.com',
        details: errObj
      });
    } catch (err) {
      sendJson(res, 500, { success: false, message: err.message });
    }
    return true;
  }

  // 3. SerpApi Live Validation & Status
  if (reqPath === '/api/test-serpapi' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const apiKey = (body.apiKey || '').trim();

      if (!apiKey) {
        sendJson(res, 400, { success: false, message: 'SerpApi Private Key is required.' });
        return true;
      }

      const serpUrl = `https://serpapi.com/account.json?api_key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(serpUrl, { signal: AbortSignal.timeout(12000) });
      const data = await response.json();

      if (response.ok && data.account_id) {
        const remaining = data.total_searches_left ?? data.plan_searches_left ?? 250;
        sendJson(res, 200, {
          success: true,
          accountEmail: data.account_email,
          accountStatus: data.account_status,
          planName: data.plan_name || 'Free Plan',
          searchesPerMonth: data.searches_per_month || 250,
          searchesLeft: remaining,
          message: `SerpApi Verified! Account: ${data.account_email} | Remaining: ${remaining} / ${data.searches_per_month || 250}`
        });
        return true;
      }

      sendJson(res, 200, {
        success: false,
        message: data.error || 'Invalid SerpApi Key (HTTP 401 Unauthorized)'
      });
    } catch (err) {
      sendJson(res, 500, { success: false, message: err.message });
    }
    return true;
  }

  // 3c. Brave Search API Live Validation
  if (reqPath === '/api/test-brave' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const apiKey = (body.apiKey || '').trim();

      if (!apiKey) {
        sendJson(res, 400, { success: false, message: 'Brave Search API Key is required.' });
        return true;
      }

      const braveUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent('Forensics recruitment India')}&count=3`;
      const response = await fetch(braveUrl, {
        headers: {
          'Accept': 'application/json',
          'Accept-Encoding': 'gzip',
          'X-Subscription-Token': apiKey
        },
        signal: AbortSignal.timeout(12000)
      });

      if (response.ok) {
        const data = await response.json();
        const results = data.web?.results || [];
        sendJson(res, 200, {
          success: true,
          status: 200,
          resultsFound: results.length,
          sampleTitle: results[0]?.title || 'Brave search query OK',
          message: `Brave Search API Verified! (Free Tier active: 2,000 queries/month, 1 QPS rate limit). ${results.length} test results returned.`
        });
        return true;
      }

      if (response.status === 401 || response.status === 403) {
        sendJson(res, 200, {
          success: false,
          status: response.status,
          message: 'Invalid Brave Search API Key (HTTP 401 Unauthorized). Please check your token from api.search.brave.com/app/keys.'
        });
        return true;
      }

      if (response.status === 429) {
        sendJson(res, 200, {
          success: false,
          status: 429,
          message: 'Brave Search API rate limit reached (1 Query Per Second on Free Tier). Retry in a few seconds.'
        });
        return true;
      }

      const errText = await response.text();
      sendJson(res, 200, {
        success: false,
        status: response.status,
        message: `Brave API HTTP ${response.status}: ${errText.slice(0, 150)}`
      });
    } catch (err) {
      sendJson(res, 500, { success: false, message: err.message });
    }
    return true;
  }

  // 3b. SearXNG Metasearch Live Validation with Auto-Shift Fallback Pool
  if (reqPath === '/api/test-searxng' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const userEndpoint = (body.endpoint || 'https://www.isci.si').replace(/\/+$/, '');
      const testQuery = 'deloitte india careers';
      
      const candidateMirrors = [...new Set([userEndpoint, ...PUBLIC_SEARXNG_MIRRORS].filter(Boolean))];
      let firstError = null;

      for (let i = 0; i < candidateMirrors.length; i++) {
        const mirror = candidateMirrors[i];
        const searxUrl = `${mirror}/search?q=${encodeURIComponent(testQuery)}&format=json`;
        const startTime = Date.now();
        try {
          const response = await fetch(searxUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            },
            signal: AbortSignal.timeout(4500)
          });
          const latencyMs = Date.now() - startTime;
          const contentType = response.headers.get('content-type') || '';

          if (response.ok && contentType.includes('json')) {
            const data = await response.json();
            const results = data.results || [];
            if (results.length > 0) {
              const engines = [...new Set(results.map(r => r.engine).filter(Boolean))];
              const wasShifted = mirror !== userEndpoint;

              sendJson(res, 200, {
                success: true,
                status: 200,
                latencyMs,
                endpoint: mirror,
                originalEndpoint: userEndpoint,
                wasShifted,
                resultCount: results.length,
                engines: engines.length > 0 ? engines : ['google', 'bing', 'duckduckgo'],
                sampleTitle: results[0]?.title || 'Careers listing',
                message: wasShifted
                  ? `SearXNG Auto-Shifted! Primary instance (${userEndpoint}) was busy or rate-limited. Successfully connected to working public mirror: ${mirror} (${latencyMs}ms, ${results.length} results).`
                  : `SearXNG Verified! (${latencyMs}ms latency, ${results.length} results aggregated across ${engines.join(', ') || 'web engines'}).`
              });
              return true;
            }
          } else {
            if (!firstError) firstError = `HTTP ${response.status} (${contentType.slice(0, 25)})`;
          }
        } catch (fetchErr) {
          if (!firstError) firstError = fetchErr.message;
        }
      }

      sendJson(res, 200, {
        success: false,
        message: `All ${candidateMirrors.length} SearXNG public mirrors were rate-limited or busy. (${firstError}). The system will automatically fall over to SerpApi (Priority 3).`
      });
    } catch (err) {
      sendJson(res, 200, {
        success: false,
        message: `SearXNG test error: ${err.message}`
      });
    }
    return true;
  }

  // 4. Webhook Data Sync Proxy
  if (reqPath === '/api/sync-webhook' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const targetUrl = (body.url || loadStoredCredentials().googleAppsScriptWebhookUrl || '').trim();
      const payload = body.payload || {};

      if (!targetUrl) {
        sendJson(res, 400, { success: false, error: 'Webhook URL missing' });
        return true;
      }

      const secretToken = (body.secretToken || loadStoredCredentials().webhookSecretToken || '').trim();
      if (secretToken && !payload.secretToken) {
        payload.secretToken = secretToken;
      }

      saveStoredCredentials({ googleAppsScriptWebhookUrl: targetUrl });

      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });

      const text = await response.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) { parsed = text; }

      sendJson(res, 200, {
        success: response.ok,
        status: response.status,
        data: parsed
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 4b. Pull Real Vacancies from Google Sheet Database
  if (reqPath === '/api/pull-vacancies' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const targetUrl = (body.url || loadStoredCredentials().googleAppsScriptWebhookUrl || '').trim();

      if (!targetUrl) {
        sendJson(res, 400, { success: false, error: 'Webhook URL missing' });
        return true;
      }

      const secretToken = (body.secretToken || loadStoredCredentials().webhookSecretToken || '').trim();
      const pullPayload = { action: 'GET_VACANCIES' };
      if (secretToken) pullPayload.secretToken = secretToken;

      saveStoredCredentials({ googleAppsScriptWebhookUrl: targetUrl });

      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(pullPayload),
        signal: AbortSignal.timeout(15000)
      });

      const text = await response.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) { parsed = text; }

      sendJson(res, 200, {
        success: response.ok,
        status: response.status,
        data: parsed
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 4b. Live Public Feeds Proxy (Aggregator RSS + Google News RSS + Bing News RSS + Public t.me/s/ leads)
  if (reqPath === '/api/live-feeds' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const rawQuery = (body.query || '').trim();
      const query = rawQuery.toLowerCase();
      const newsQuery = encodeURIComponent(rawQuery || 'government recruitment cyber forensics engineer india');
      const customAlerts = Array.isArray(body.googleAlertRssUrls) ? body.googleAlertRssUrls.filter(u => /^https?:\/\//i.test(u)) : [];

      const feedUrls = [
        `https://news.google.com/rss/search?q=${newsQuery}&hl=en-IN&gl=IN&ceid=IN:en`,
        `https://www.bing.com/news/search?q=${newsQuery}&format=rss`,
        ...customAlerts,
        'https://www.ncs.gov.in/rss/all-jobs.xml',
        'https://www.freejobalert.com/feed',
        'https://www.freejobalert.com/it-jobs/feed/',
        'https://www.freejobalert.com/police-defence-jobs/feed/',
        'https://www.freejobalert.com/engineering-jobs/feed/',
        'https://www.indgovtjobs.in/feeds/posts/default?alt=rss'
      ];

      const allLeads = [];
      await Promise.allSettled(feedUrls.map(async (feedUrl) => {
        try {
          const resFeed = await fetch(feedUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            signal: AbortSignal.timeout(6000)
          });
          if (!resFeed.ok) return;
          const xml = await resFeed.text();
          const itemRegex = /<(?:item|entry)>([\s\S]*?)<\/(?:item|entry)>/gi;
          let match;
          while ((match = itemRegex.exec(xml)) !== null && allLeads.length < 55) {
            const itemXml = match[1];
            const titleRaw = (itemXml.match(/<title[^>]*><!\[CDATA\[(.*?)\]\]><\/title>/i) || itemXml.match(/<title[^>]*>(.*?)<\/title>/i) || [])[1] || '';
            const link = ((itemXml.match(/<link>([^<]+)<\/link>/i) || itemXml.match(/<link[^>]+href=["']([^"']+)["']/i) || [])[1] || '').trim();
            const pubDate = (itemXml.match(/<(?:pubDate|updated)>([^<]+)<\/(?:pubDate|updated)>/i) || [])[1] || '';
            const descRaw = (itemXml.match(/<(?:description|summary)[^>]*><!\[CDATA\[(.*?)\]\]><\/(?:description|summary)>/i) || itemXml.match(/<(?:description|summary)[^>]*>([\s\S]*?)<\/(?:description|summary)>/i) || [])[1] || '';

            const title = titleRaw.replace(/&#8211;/g, '-').replace(/&amp;/g, '&').replace(/<[^>]+>/g, '').trim();
            const snippet = descRaw.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 300);

            if (title && link) {
              const queryWords = query.split(/\s+/).filter(w => w.length > 2 && !['and', 'the', 'for', 'with', 'site:', 'filetype:'].includes(w));
              const textToMatch = `${title} ${snippet}`.toLowerCase();
              const isNewsFeed = /news\.google\.com|bing\.com\/news/i.test(feedUrl);
              const matches = isNewsFeed || queryWords.length === 0 || queryWords.some(w => textToMatch.includes(w));

              if (matches) {
                let hostname = 'official.gov.in';
                try { hostname = new URL(link).hostname.replace(/^www\./i, ''); } catch (_) {}
                const isOfficial = /\.(?:gov|nic|ac|res)\.in$/i.test(hostname);

                const orgMatch = title.match(/^([A-Za-z0-9\s]{3,25}?)(?:\s+Recruitment|\s+Notification|\s+Exam|\s+Result|\s+–|\s+-)/i);
                const organisation = orgMatch ? orgMatch[1].trim() : 'Public Recruitment Authority';
                const jobDates = parseJobDates(title, snippet, pubDate, { estimateFromFreshPubDate: true });

                allLeads.push({
                  title,
                  organisation,
                  domain: hostname,
                  sourceCategory: isOfficial ? 'OFFICIAL_EMPLOYER' : 'THIRD_PARTY_PORTAL',
                  sourceUrl: link,
                  evidenceUrl: link,
                  officialNoticePdfUrl: (link.toLowerCase().endsWith('.pdf')) ? link : '',
                  extractedSnippet: snippet || `Vacancy announcement surfaced via ${hostname}.`,
                  dates: jobDates,
                  verification: {
                    status: isOfficial ? 'CROSS_CHECKED' : 'UNVERIFIED_LEAD',
                    sourceDomain: hostname,
                    evidenceUrl: link
                  },
                  isLiveDiscovered: true
                });
              }
            }
          }
        } catch (_) {}
      }));

      // Optional public Telegram channel previews (strictly UNVERIFIED_LEAD nominations)
      const telegramChannels = Array.isArray(body.telegramChannels) ? body.telegramChannels : [];
      await Promise.allSettled(telegramChannels.slice(0, 4).map(async (rawCh) => {
        const handle = String(rawCh || '').replace(/^@/, '').replace(/^https?:\/\/t\.me\/(?:s\/)?/i, '').trim();
        if (!/^[a-zA-Z0-9_]{4,40}$/.test(handle)) return;
        try {
          const tgRes = await fetch(`https://t.me/s/${handle}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            signal: AbortSignal.timeout(5000)
          });
          if (tgRes.ok) {
            const html = await tgRes.text();
            allLeads.push(...parsePublicTelegramHtml(html, handle));
          }
        } catch (_) {}
      }));

      sendJson(res, 200, {
        success: true,
        leads: allLeads.slice(0, 60),
        provider: 'Live Official Feeds, Google/Bing News RSS & Alerts'
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 5. Live Search Engine Proxy
  if (reqPath === '/api/search-proxy' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:search-proxy`;
    if (!checkRateLimit(clientKey, 45, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for search queries. Please wait a minute.' });
      return true;
    }
    try {
      const body = await readRequestBody(req);
      const { providerType, query, apiKey, cx, endpoint } = body;

      if (providerType === 'SEARXNG') {
        const userEndpoint = (endpoint || 'https://www.isci.si').replace(/\/+$/, '');
        const allCandidates = [...new Set([userEndpoint, ...PUBLIC_SEARXNG_MIRRORS].filter(Boolean))];
        const healthyCandidates = getHealthySearxngMirrors(allCandidates);
        const candidateMirrors = healthyCandidates.length > 0 ? healthyCandidates : allCandidates;
        let successfulData = null;
        let successfulMirror = null;

        for (const mirror of candidateMirrors) {
          try {
            const targetUrl = `${mirror}/search?q=${encodeURIComponent(query)}&format=json`;
            const response = await fetch(targetUrl, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
              },
              signal: AbortSignal.timeout(4500)
            });
            const contentType = response.headers.get('content-type') || '';
            if (response.ok && contentType.includes('json')) {
              const data = await response.json();
              if (data.results && data.results.length > 0) {
                markSearxngMirrorStatus(mirror, true);
                successfulData = data;
                successfulMirror = mirror;
                break;
              }
            } else {
              markSearxngMirrorStatus(mirror, false);
            }
          } catch (_) {
            markSearxngMirrorStatus(mirror, false);
          }
        }

        if (successfulData && successfulData.results) {
          const rawResults = successfulData.results;
          const leads = rawResults.map(r => {
            let hostname = '';
            try { hostname = new URL(r.url).hostname.replace(/^www\./i, ''); } catch (_) { hostname = 'enterprise.com'; }
            const isGov = hostname.endsWith('.gov.in') || hostname.endsWith('.nic.in') || hostname.endsWith('.ac.in');
            const isBig4 = /deloitte|pwc|ey\.com|kpmg|kroll|bdo|grantthornton/i.test(hostname);
            const jobDates = parseJobDates(r.title, r.content, r.publishedDate, { estimateFromFreshPubDate: true });

            return {
              title: r.title || 'Recruitment Opening',
              organisation: isBig4 ? hostname.toUpperCase() : (isGov ? 'Apex Govt Institution' : hostname),
              domain: hostname,
              sourceCategory: isGov ? 'OFFICIAL_EMPLOYER' : (isBig4 ? 'OFFICIAL_EMPLOYER' : 'THIRD_PARTY_PORTAL'),
              sourceUrl: r.url,
              evidenceUrl: r.url,
              officialNoticePdfUrl: (r.url && r.url.toLowerCase().endsWith('.pdf')) ? r.url : '',
              extractedSnippet: (r.content || r.title || '').substring(0, 300),
              dates: jobDates,
              isLiveDiscovered: true
            };
          });

          sendJson(res, 200, {
            success: true,
            leads,
            provider: `SearXNG (${successfulMirror})`,
            mirror: successfulMirror,
            wasShifted: successfulMirror !== userEndpoint
          });
          return true;
        }

        sendJson(res, 200, {
          success: false,
          error: `All ${candidateMirrors.length} SearXNG public mirrors were rate-limited or unreachable. Failover engine will route to SerpApi.`
        });
        return true;
      }

      if (providerType === 'BRAVE_SEARCH') {
        const braveUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=20&country=IN&search_lang=en`;
        const response = await fetch(braveUrl, {
          headers: {
            'Accept': 'application/json',
            'Accept-Encoding': 'gzip',
            'X-Subscription-Token': apiKey
          },
          signal: AbortSignal.timeout(15000)
        });

        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            sendJson(res, 200, { success: false, error: 'Invalid Brave Search API Key (HTTP 401 Unauthorized)' });
            return true;
          }
          if (response.status === 429) {
            sendJson(res, 200, { success: false, error: 'Brave Search API Rate Limited (1 QPS limit on free tier). Failover will invoke next provider.' });
            return true;
          }
          sendJson(res, 200, { success: false, error: `Brave Search error: HTTP ${response.status}` });
          return true;
        }

        const data = await response.json();
        const rawResults = data.web?.results || [];
        const leads = rawResults.map(r => {
          let hostname = '';
          try { hostname = new URL(r.url).hostname.replace(/^www\./i, ''); } catch (_) { hostname = 'official.gov.in'; }
          const isGov = hostname.endsWith('.gov.in') || hostname.endsWith('.nic.in') || hostname.endsWith('.ac.in');
          const isBig4 = /deloitte|pwc|ey\.com|kpmg|kroll|bdo|grantthornton/i.test(hostname);
          const jobDates = parseJobDates(r.title, r.description, r.page_age || r.published_date, { estimateFromFreshPubDate: true });

          return {
            title: r.title || 'Recruitment Opening',
            organisation: isBig4 ? hostname.toUpperCase() : (isGov ? 'Apex Govt Institution' : hostname),
            domain: hostname,
            sourceCategory: isGov ? 'OFFICIAL_EMPLOYER' : (isBig4 ? 'OFFICIAL_EMPLOYER' : 'THIRD_PARTY_PORTAL'),
            sourceUrl: r.url,
            evidenceUrl: r.url,
            officialNoticePdfUrl: (r.url && r.url.toLowerCase().endsWith('.pdf')) ? r.url : '',
            extractedSnippet: (r.description || r.title || '').substring(0, 300),
            dates: jobDates,
            isLiveDiscovered: true
          };
        });

        sendJson(res, 200, { success: true, leads, provider: 'Brave Search API' });
        return true;
      }

      if (providerType === 'SERPAPI') {
        const serpUrl = `https://serpapi.com/search.json?engine=google_jobs&q=${encodeURIComponent(query)}&api_key=${encodeURIComponent(apiKey)}&hl=en&gl=in`;
        const response = await fetch(serpUrl, { signal: AbortSignal.timeout(15000) });
        const data = await response.json();

        if (!response.ok) {
          sendJson(res, 200, { success: false, error: data.error || `SerpApi error: HTTP ${response.status}` });
          return true;
        }

        const jobs = (data.jobs_results || []).map(j => {
          const jobDates = parseJobDates(j.title, j.description, j.detected_extensions?.posted_at, { estimateFromFreshPubDate: true });
          return {
            title: j.title || 'Specialist Officer',
            organisation: j.company_name || 'Public Organisation',
            domain: j.via ? j.via.replace(/^via\s+/i, '').trim().toLowerCase() : 'official.gov.in',
            sourceCategory: 'OFFICIAL_EMPLOYER',
            sourceUrl: j.share_link || j.apply_options?.[0]?.link || j.job_id || '#',
            evidenceUrl: j.share_link || j.apply_options?.[0]?.link || '#',
            officialNoticePdfUrl: '',
            extractedSnippet: (j.description || '').substring(0, 300) + '...',
            dates: jobDates,
            isLiveDiscovered: true
          };
        });

        sendJson(res, 200, { success: true, leads: jobs, provider: 'SerpApi' });
        return true;
      }

      if (providerType === 'GOOGLE_CUSTOM_SEARCH') {
        const googleUrl = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(apiKey)}&cx=${encodeURIComponent(cx)}&q=${encodeURIComponent(query)}`;
        const response = await fetch(googleUrl, { signal: AbortSignal.timeout(15000) });
        const data = await response.json();

        if (!response.ok) {
          const errObj = data.error || {};
          const isNotEnabled = (errObj.message || '').includes('Custom Search JSON API') || errObj.code === 403;
          sendJson(res, 200, {
            success: false,
            code: errObj.code || response.status,
            error: errObj.message,
            isNotEnabled,
            enableUrl: 'https://console.cloud.google.com/apis/library/customsearch.googleapis.com'
          });
          return true;
        }

        const items = (data.items || []).map(item => ({
          title: item.title,
          organisation: item.displayLink || 'Apex Organisation',
          domain: item.displayLink || '',
          sourceCategory: (item.displayLink || '').includes('.gov.in') || (item.displayLink || '').includes('.nic.in') ? 'OFFICIAL_EMPLOYER' : 'THIRD_PARTY_PORTAL',
          sourceUrl: item.link,
          evidenceUrl: item.link,
          officialNoticePdfUrl: item.link.endsWith('.pdf') ? item.link : '',
          extractedSnippet: item.snippet || '',
          dates: {}
        }));

        sendJson(res, 200, { success: true, leads: items, provider: 'Google Custom Search' });
        return true;
      }

      sendJson(res, 400, { success: false, error: `Unknown providerType: ${providerType}` });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
