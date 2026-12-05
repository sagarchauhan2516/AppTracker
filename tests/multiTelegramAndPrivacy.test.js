import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  isValidTelegramTarget,
  parseTelegramChatIds,
  mergeTelegramChatIds,
  dispatchTelegramMessageSafe,
  buildShowAllVacanciesReplyMarkup,
  formatAllVacanciesTelegramChunks,
  processTelegramUpdatesBatch,
  getRememberedDiscoveredTelegramChats,
  collectSeriousActionItems,
  dispatchOwnerActionAlert,
  resolveNotificationRoleContext,
  inferVacancyMatchedRole,
  getCorsOrigin,
  ROOT_DIR
} from '../server/context.js';
import { TelegramAlertEngine } from '../js/engine/telegramAlertEngine.js';
import { StorageService } from '../js/services/storageService.js';

test('isValidTelegramTarget validates numeric user/group/channel IDs and @usernames', () => {
  assert.equal(isValidTelegramTarget('5451190370'), true);
  assert.equal(isValidTelegramTarget('-1001234567890'), true);
  assert.equal(isValidTelegramTarget('@vacancy_alerts_in'), true);
  assert.equal(isValidTelegramTarget('abc'), false);
  assert.equal(isValidTelegramTarget('@ab'), false);
  assert.equal(isValidTelegramTarget('12'), false);
});

test('parseTelegramChatIds splits, deduplicates, and isolates invalid tokens', () => {
  const res = parseTelegramChatIds('5451190370, -1001234567890; @MyChannel\n5451190370 @mychannel bad_id');
  assert.deepEqual(res.validIds, ['5451190370', '-1001234567890', '@MyChannel']);
  assert.deepEqual(res.invalidIds, ['bad_id']);
});

test('mergeTelegramChatIds appends newly discovered targets without overwriting existing ones', () => {
  const merged = mergeTelegramChatIds('5451190370, -100999888777', ['987654321', '5451190370', '@cyber_jobs']);
  assert.equal(merged, '5451190370, -100999888777, 987654321, @cyber_jobs');
});

test('dispatchTelegramMessageSafe broadcasts to multiple IDs with HTML fallback', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let seq = 0;

  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, payload });
    seq++;
    // Simulate HTML parse error on first attempt for second target, then plain-text retry succeeds
    if (payload.chat_id === '999888777' && payload.parse_mode === 'HTML') {
      return {
        json: async () => ({ ok: false, description: "Bad Request: can't parse entities" })
      };
    }
    return {
      json: async () => ({ ok: true, result: { message_id: 100 + seq } })
    };
  };

  try {
    const out = await dispatchTelegramMessageSafe(
      '123456:TEST_TOKEN',
      '5451190370, 999888777, invalid_tok, 5451190370',
      '<b>Test</b> Alert',
      true
    );
    assert.equal(out.totalTargets, 2);
    assert.equal(out.sentCount, 2);
    assert.deepEqual(out.invalidIds, ['invalid_tok']);
    assert.equal(out.results.length, 2);
    assert.equal(out.results.every(r => r.ok), true);
    // 1st target: 1 call; 2nd target: 1 HTML + 1 plain fallback = 3 total calls
    assert.equal(calls.length, 3);
    assert.equal(calls[2].payload.text, 'Test Alert');
    assert.equal(calls[2].payload.parse_mode, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getCorsOrigin permits same-host Tailscale Serve reverse proxy origins', () => {
  const tsOrigin = getCorsOrigin({
    headers: {
      origin: 'https://workstation.tailnet-abc.ts.net',
      'x-forwarded-host': 'workstation.tailnet-abc.ts.net'
    }
  });
  assert.equal(tsOrigin, 'https://workstation.tailnet-abc.ts.net');

  const blocked = getCorsOrigin({
    headers: {
      origin: 'https://evil-site.example.com',
      host: 'localhost:3001'
    }
  });
  assert.notEqual(blocked, 'https://evil-site.example.com');
});

test('Code.gs protects multi-recipient email privacy using BCC and includes owner escalation + Telegram dispatch', () => {
  const codeGs = fs.readFileSync(path.join(ROOT_DIR, 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(codeGs, /function sendPrivacyAwareGmail\(/);
  assert.match(codeGs, /mailOptions\.bcc\s*=\s*emails\.slice\(1\)\.join\(', '\)/);
  assert.match(codeGs, /OWNER_ACTION_EMAIL:\s*'sagarmc2516@gmail\.com'/);
  assert.match(codeGs, /function dispatchTelegramFromAppsScript\(/);
  assert.match(codeGs, /function sendOwnerActionRequiredEmail\(/);
  assert.match(codeGs, /LAST_OWNER_ACTION_HASH/);
  assert.match(codeGs, /action === 'OWNER_ACTION_ALERT'/);
  assert.match(codeGs, /All Currently Active Opportunities/);
  assert.match(codeGs, /action=VIEW_ALL/);
  assert.match(codeGs, /function renderPublicReadOnlyVacanciesHtml\(/);
});

test('collectSeriousActionItems flags urgent deadlines (<=3d), corrigenda, review items, and blocked portals', () => {
  const summary = collectSeriousActionItems({
    todayIso: '2026-12-05',
    activeVacancies: [
      { id: 'v1', title: 'Urgent Post', dates: { closingDate: '2026-12-07' } },
      { id: 'v2', title: 'Normal Post', dates: { closingDate: '2026-12-20' } },
      { id: 'v3', title: 'Check PDF Post', needsReview: true, dates: { closingDate: '2026-12-25' } }
    ],
    extendedVacancies: [
      { id: 'v4', title: 'Corrigendum Date Extended', deadlineExtended: true }
    ],
    portalErrors: ['e1', 'e2', 'e3']
  });

  assert.equal(summary.hasSeriousActions, true);
  assert.equal(summary.urgentDeadlines.length, 1);
  assert.equal(summary.urgentDeadlines[0].id, 'v1');
  assert.equal(summary.urgentDeadlines[0].daysLeft, 2);
  assert.equal(summary.corrigenda.length, 1);
  assert.equal(summary.needsReview.length, 1);
  assert.equal(summary.blockedPortals.length, 3);

  const calm = collectSeriousActionItems({
    todayIso: '2026-12-05',
    activeVacancies: [{ id: 'v2', title: 'Normal Post', dates: { closingDate: '2026-12-20' } }],
    portalErrors: ['e1']
  });
  assert.equal(calm.hasSeriousActions, false);
});

test('dispatchOwnerActionAlert posts OWNER_ACTION_ALERT exclusively to ownerEmail when serious actions exist', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody = null;

  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      text: async () => JSON.stringify({ status: 'SUCCESS', dispatched: true, ownerEmail: capturedBody.ownerEmail })
    };
  };

  try {
    const skipped = await dispatchOwnerActionAlert('https://script.google.com/macros/s/demo/exec', 'sec', {
      hasSeriousActions: false
    });
    assert.equal(skipped.dispatched, false);

    const res = await dispatchOwnerActionAlert('https://script.google.com/macros/s/demo/exec', 'sec', {
      hasSeriousActions: true,
      ownerEmail: 'sagarmc2516@gmail.com',
      urgentDeadlines: [{ id: 'v1', title: 'Urgent Cyber Post', daysLeft: 1 }],
      source: 'Unit Test'
    });
    assert.equal(res.dispatched, true);
    assert.equal(capturedBody.action, 'OWNER_ACTION_ALERT');
    assert.equal(capturedBody.ownerEmail, 'sagarmc2516@gmail.com');
    assert.equal(capturedBody.secretToken, 'sec');
    assert.equal(capturedBody.urgentDeadlines.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Role context attribution populates Profile & Target Role(s) across Email & Telegram alerts', () => {
  const ctx = resolveNotificationRoleContext({
    name: 'Forensic Cyber Track',
    roles: ['Cyber Forensics Analyst', 'Incident Response Analyst', 'Digital Evidence Examiner']
  });
  assert.equal(ctx.profileName, 'Forensic Cyber Track');
  assert.equal(ctx.roles.length, 3);
  assert.match(ctx.rolesSummary, /Cyber Forensics Analyst/);

  const matched = inferVacancyMatchedRole({ title: 'Recruitment of Incident Response Analyst at CERT-In' }, ctx);
  assert.equal(matched, 'Incident Response Analyst');

  const digest = TelegramAlertEngine.formatDailyDigest([], {
    name: ctx.profileName,
    roles: ctx.roles
  });
  assert.match(digest, /\*Portal Profile:\* Forensic Cyber Track/);
  assert.match(digest, /\*Notified For Role\(s\):\* Cyber Forensics Analyst, Incident Response Analyst/);

  const codeGs = fs.readFileSync(path.join(ROOT_DIR, 'google-apps-script', 'Code.gs'), 'utf8');
  assert.match(codeGs, /function resolveCodeGsProfileRoles\(/);
  assert.match(codeGs, /Notified For Profile:/);
  assert.match(codeGs, /Target Role\(s\):/);
  assert.match(codeGs, /Notified For Role\(s\):/);
});

test('StorageService.applyAlertChannelsToAllProfiles propagates multi-email and multi-Telegram IDs across every role profile', () => {
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => mem.get(k) || null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k)
  };
  const storage = new StorageService(mockStorage);
  const initialCount = storage.getProfiles().length;
  assert.ok(initialCount >= 2, 'Expected multiple default role profiles');

  const updated = storage.applyAlertChannelsToAllProfiles({
    emailAddress: 'sagarmc2516@gmail.com, friend@example.com, sagarmc2516@gmail.com',
    telegramChatId: '5451190370, 987654321, 5451190370',
    emailAlertsEnabled: true,
    telegramAlertsEnabled: true
  });

  assert.equal(updated.length, initialCount);
  for (const prof of updated) {
    assert.equal(prof.emailRecipient, 'sagarmc2516@gmail.com, friend@example.com');
    assert.equal(prof.scheduleSettings.emailAddress, 'sagarmc2516@gmail.com, friend@example.com');
    assert.deepEqual(prof.scheduleSettings.notificationEmails, ['sagarmc2516@gmail.com', 'friend@example.com']);
    assert.equal(prof.scheduleSettings.telegramChatId, '5451190370, 987654321');
    assert.equal(prof.scheduleSettings.telegramAlertsEnabled, true);
    assert.equal(prof.scheduleSettings.emailAlertsEnabled, true);
  }
});

test('buildShowAllVacanciesReplyMarkup & dispatchTelegramMessageSafe attach Show All inline button', async () => {
  const originalFetch = globalThis.fetch;
  let capturedPayload = null;
  globalThis.fetch = async (url, init) => {
    capturedPayload = JSON.parse(init.body);
    return { json: async () => ({ ok: true, result: { message_id: 901 } }) };
  };
  try {
    const markup = buildShowAllVacanciesReplyMarkup(17);
    assert.equal(markup.inline_keyboard[0][0].callback_data, 'SHOW_ALL_VACANCIES');
    assert.match(markup.inline_keyboard[0][0].text, /17/);

    const res = await dispatchTelegramMessageSafe('123:TOK', '5451190370', '<b>Top 4</b>', true, {
      includeShowAllButton: true,
      totalVacancyCount: 17
    });
    assert.equal(res.sentCount, 1);
    assert.equal(capturedPayload.reply_markup.inline_keyboard[0][0].callback_data, 'SHOW_ALL_VACANCIES');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('formatAllVacanciesTelegramChunks splits large vacancy lists under maxChars with role labels', () => {
  const mockVacancies = Array.from({ length: 6 }, (_, i) => ({
    id: `v-${i + 1}`,
    title: `Digital Forensics Officer Batch ${i + 1}`,
    organisation: `Centre ${i + 1}`,
    sourceUrl: `https://example.gov.in/notice/${i + 1}`,
    dates: { closingDate: '2026-12-25' }
  }));

  const chunks = formatAllVacanciesTelegramChunks(mockVacancies, {
    name: 'DFIR Track',
    roles: ['Digital Forensics Examiner', 'Cyber Forensics Analyst']
  }, 420);

  assert.ok(chunks.length >= 2, 'Expected chunked messages when maxChars is 420');
  const combined = chunks.join('\n');
  assert.match(combined, /ALL ACTIVE VACANCIES \(6\)/);
  assert.match(combined, /Portal Profile:.*DFIR Track/);
  assert.match(combined, /Matched Role:.*Digital Forensics Examiner/);
  assert.match(combined, /Digital Forensics Officer Batch 6/);
});

test('processTelegramUpdatesBatch handles SHOW_ALL_VACANCIES callback and remembers discovered chat', async () => {
  const originalFetch = globalThis.fetch;
  const sentCalls = [];
  globalThis.fetch = async (url, init) => {
    sentCalls.push({ url, body: JSON.parse(init.body) });
    return { json: async () => ({ ok: true, result: { message_id: 777 } }) };
  };

  try {
    const out = await processTelegramUpdatesBatch('123:TOK', [
      {
        update_id: 5001,
        callback_query: {
          id: 'cb-123',
          data: 'SHOW_ALL_VACANCIES',
          message: {
            chat: { id: 987654321, first_name: 'Rohan', type: 'private' }
          }
        }
      }
    ]);

    assert.equal(out.handled, 1);
    assert.ok(sentCalls.some(c => c.url.endsWith('/answerCallbackQuery') && c.body.callback_query_id === 'cb-123'));
    assert.ok(sentCalls.some(c => c.url.endsWith('/sendMessage') && String(c.body.chat_id) === '987654321' && /ALL ACTIVE VACANCIES/.test(c.body.text)));
    const cached = getRememberedDiscoveredTelegramChats();
    assert.ok(cached.some(c => c.id === '987654321' && c.title === 'Rohan'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
