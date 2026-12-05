import {
  sendJson,
  readRequestBody,
  checkRateLimit,
  loadStoredCredentials,
  saveStoredCredentials,
  parseTelegramChatIds,
  mergeTelegramChatIds,
  dispatchTelegramMessageSafe,
  resolveNotificationRoleContext,
  rememberDiscoveredTelegramChat,
  getRememberedDiscoveredTelegramChats,
  sendAllActiveVacanciesToTelegram,
  loadStoredLiveVacancies
} from '../context.js';
import { TelegramAlertEngine } from '../../js/engine/telegramAlertEngine.js';

export async function handleAlertRoutes(req, res, reqPath) {
  // Telegram Get Updates
  if (reqPath === '/api/telegram-get-updates' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      let body = {};
      if (req.method === 'POST') body = await readRequestBody(req);
      const creds = loadStoredCredentials();
      const botToken = (body.botToken || creds.telegramBotToken || '').trim();

      if (!botToken) {
        sendJson(res, 400, { success: false, error: 'Telegram Bot Token is required.' });
        return true;
      }

      let botUser = null;
      let botUrl = null;
      try {
        const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, { signal: AbortSignal.timeout(6000) });
        const meData = await meRes.json();
        if (meData.ok) {
          botUser = meData.result;
          botUrl = `https://t.me/${botUser.username}`;
        }
      } catch (_) {}

      const updatesRes = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=50`, {
        signal: AbortSignal.timeout(10000)
      });
      const updatesData = await updatesRes.json();

      if (!updatesData.ok) {
        sendJson(res, 200, {
          success: false,
          botUser,
          botUrl,
          error: updatesData.description || 'Failed to fetch updates from Telegram API.'
        });
        return true;
      }

      const updates = updatesData.result || [];
      const discoveredChats = [];
      const seenIds = new Set();

      for (let i = updates.length - 1; i >= 0; i--) {
        const u = updates[i];
        const chat = u.message?.chat || u.channel_post?.chat || u.my_chat_member?.chat || u.callback_query?.message?.chat;
        if (chat && !seenIds.has(String(chat.id))) {
          seenIds.add(String(chat.id));
          const entry = rememberDiscoveredTelegramChat(chat, u.message?.text || u.channel_post?.text || 'Activity');
          if (entry) discoveredChats.push(entry);
        }
      }

      // Include chats cached earlier by the background Telegram interaction poller
      for (const cached of getRememberedDiscoveredTelegramChats()) {
        if (!seenIds.has(cached.id)) {
          seenIds.add(cached.id);
          discoveredChats.push(cached);
        }
      }

      const latestChat = discoveredChats[0] || null;
      const existingChatIds = parseTelegramChatIds(creds.telegramChatId).validIds;
      const allDiscoveredIds = discoveredChats.map(c => c.id);
      const mergedChatIds = discoveredChats.length > 0
        ? mergeTelegramChatIds(existingChatIds, allDiscoveredIds)
        : existingChatIds.join(', ');

      // Preserve existing configured targets while merging newly discovered chats cleanly
      if (discoveredChats.length > 0 && body.autoMerge !== false) {
        saveStoredCredentials({ telegramChatId: mergedChatIds });
      }

      sendJson(res, 200, {
        success: true,
        botUser,
        botUrl,
        totalUpdates: updates.length,
        discoveredChats,
        existingChatIds,
        mergedChatIds,
        latestChatId: latestChat ? latestChat.id : null,
        latestChat,
        message: discoveredChats.length > 0
          ? `Discovered ${discoveredChats.length} Telegram chat(s): ${discoveredChats.map(c => `${c.title} (${c.id})`).join(', ')}`
          : `No chat activity found yet. Please open ${botUrl || 'your bot in Telegram'} and click START first.`
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Test Telegram Connection
  if (reqPath === '/api/test-telegram' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const creds = loadStoredCredentials();
      const botToken = (body.botToken || creds.telegramBotToken || '').trim();
      let chatId = (body.chatId || creds.telegramChatId || '').trim();

      if (!botToken) {
        sendJson(res, 400, { success: false, error: 'Telegram Bot Token is required.' });
        return true;
      }

      const getMeRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, {
        signal: AbortSignal.timeout(10000)
      });
      const getMeData = await getMeRes.json();

      if (!getMeData.ok) {
        sendJson(res, 200, {
          success: false,
          error: `Telegram API: ${getMeData.description || 'Invalid Bot Token'}`,
          solution: 'Please ensure you copied the entire bot token from @BotFather, e.g. 123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ'
        });
        return true;
      }

      const botUser = getMeData.result;
      const botUrl = `https://t.me/${botUser.username}`;

      if (!chatId) {
        try {
          const updRes = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=10`, {
            signal: AbortSignal.timeout(6000)
          });
          const updData = await updRes.json();
          if (updData.ok && updData.result?.length > 0) {
            const lastUpd = updData.result[updData.result.length - 1];
            const autoChat = lastUpd.message?.chat || lastUpd.channel_post?.chat;
            if (autoChat?.id) {
              chatId = String(autoChat.id);
            }
          }
        } catch (_) {}
      }

      const { validIds, invalidIds } = parseTelegramChatIds(chatId);

      if (validIds.length > 0 || invalidIds.length > 0) {
        const roleCtx = resolveNotificationRoleContext(body.profile || null);
        const targetLabel = validIds.length > 1 ? `Multi-Recipient Broadcast (${validIds.length} targets)` : `Target Chat: \`${validIds[0] || invalidIds[0]}\``;
        const pingMsg = `🛰️ *Vacancy Radar India — Bot Connection Active*\n\n` +
                        `✅ *Connection Verified Successfully!*\n` +
                        `🤖 Bot: @${botUser.username}\n` +
                        `🆔 ${targetLabel}\n` +
                        `🎯 *Portal Profile:* ${roleCtx.profileName}\n` +
                        `👔 *Notified For Role(s):* ${roleCtx.rolesSummary}\n\n` +
                        `You are now set up to receive:\n` +
                        `• 📅 Daily Vacancy Digests\n` +
                        `• 🚨 Urgent Deadlines (< 48 hours to closing)\n` +
                        `• 📜 Official Corrigenda & Date Extension Alerts\n\n` +
                        `_Automated official recruitment alert stream via Vacancy Radar India_`;

        const dispatchRes = await dispatchTelegramMessageSafe(botToken, chatId, pingMsg, true, { parseMode: 'Markdown' });
        const anySuccess = dispatchRes.sentCount > 0;
        const allSuccess = dispatchRes.totalTargets > 0 && dispatchRes.sentCount === dispatchRes.totalTargets && invalidIds.length === 0;
        const normalizedSaved = validIds.join(', ');

        if (anySuccess) {
          saveStoredCredentials({ telegramBotToken: botToken, telegramChatId: normalizedSaved });
        }

        const failedList = dispatchRes.results.filter(r => !r.ok);
        const hasChatNotFound = failedList.some(r => r.isChatNotFound);

        sendJson(res, 200, {
          success: anySuccess,
          allSuccess,
          botUser,
          botUrl,
          totalTargets: dispatchRes.totalTargets,
          successCount: dispatchRes.sentCount,
          deliveryResults: dispatchRes.results,
          invalidIds,
          chatId: normalizedSaved,
          pingSent: anySuccess,
          message: allSuccess
            ? `Telegram Bot @${botUser.username} verified across all ${dispatchRes.totalTargets} target chat(s)!`
            : `Delivered to ${dispatchRes.sentCount} of ${dispatchRes.totalTargets + invalidIds.length} target chat(s).`,
          isChatNotFound: hasChatNotFound,
          error: dispatchRes.errors.length > 0 ? dispatchRes.errors.join(' | ') : null,
          solution: hasChatNotFound
            ? `Telegram requires individual users to start the conversation first. Open ${botUrl} in Telegram, click START (or send /start), and test again. For channels or groups, make sure @${botUser.username} is added as an Admin.`
            : null
        });
        return true;
      }

      saveStoredCredentials({ telegramBotToken: botToken });
      sendJson(res, 200, {
        success: true,
        botUser,
        botUrl,
        pingSent: false,
        requiresChatId: true,
        message: `Bot @${botUser.username} is valid! Next step: Open ${botUrl} in Telegram, click START, and enter your Chat ID (or click "Auto-Detect Chat ID").`
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Send Telegram Message
  if (reqPath === '/api/send-telegram' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:send-telegram`;
    if (!checkRateLimit(clientKey, 20, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for Telegram dispatches. Please wait a minute.' });
      return true;
    }
    try {
      const body = await readRequestBody(req);
      const creds = loadStoredCredentials();
      const botToken = (body.botToken || creds.telegramBotToken || '').trim();
      const chatId = (body.chatId || creds.telegramChatId || '').trim();
      let text = (body.message || body.text || '').trim();

      if (!text && body.vacancy) {
        const roleCtx = resolveNotificationRoleContext(body.profile || null);
        text = TelegramAlertEngine.formatInstantAlert(
          body.vacancy,
          body.alertReason || 'URGENT_DEADLINE',
          { name: roleCtx.profileName, roles: roleCtx.roles }
        );
      }

      if (!botToken || !chatId) {
        sendJson(res, 400, { success: false, error: 'Both Telegram Bot Token and Chat ID are required.' });
        return true;
      }
      if (!text) {
        sendJson(res, 400, { success: false, error: 'Message text is required.' });
        return true;
      }

      const parseMode = body.parseMode || 'Markdown';
      const dispatchRes = await dispatchTelegramMessageSafe(botToken, chatId, text, false, {
        parseMode,
        includeShowAllButton: Boolean(body.includeShowAllButton),
        replyMarkup: body.replyMarkup || null,
        totalVacancyCount: body.totalVacancyCount ?? loadStoredLiveVacancies().length
      });
      const lastOk = [...dispatchRes.results].reverse().find(r => r.ok);

      sendJson(res, 200, {
        success: dispatchRes.sentCount > 0,
        allSuccess: dispatchRes.totalTargets > 0 && dispatchRes.sentCount === dispatchRes.totalTargets && dispatchRes.invalidIds.length === 0,
        totalTargets: dispatchRes.totalTargets,
        successCount: dispatchRes.sentCount,
        deliveryResults: dispatchRes.results,
        invalidIds: dispatchRes.invalidIds,
        messageId: lastOk?.messageId || null,
        error: dispatchRes.sentCount > 0 ? (dispatchRes.errors.length > 0 ? dispatchRes.errors.join(' | ') : null) : (dispatchRes.errors[0] || 'Telegram dispatch failed')
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Daily Digest
  if (reqPath === '/api/daily-digest' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const vacancies = body.vacancies || [];
      const profile = body.profile || {};
      const digestText = TelegramAlertEngine.formatDailyDigest(vacancies, profile);

      let telegramSent = false;
      let telegramError = null;
      let telegramDispatch = { sentCount: 0, totalTargets: 0, results: [], invalidIds: [] };

      if (body.sendTelegram) {
        const creds = loadStoredCredentials();
        const botToken = (body.botToken || creds.telegramBotToken || '').trim();
        const chatId = (body.chatId || creds.telegramChatId || '').trim();

        if (botToken && chatId) {
          telegramDispatch = await dispatchTelegramMessageSafe(botToken, chatId, digestText, true, {
            parseMode: 'Markdown',
            includeShowAllButton: true,
            totalVacancyCount: Array.isArray(vacancies) && vacancies.length > 0 ? vacancies.length : loadStoredLiveVacancies().length
          });
          telegramSent = telegramDispatch.sentCount > 0;
          telegramError = telegramDispatch.errors.length > 0 ? telegramDispatch.errors.join(' | ') : null;
        }
      }

      sendJson(res, 200, {
        success: true,
        digestText,
        sentToTelegram: telegramSent,
        totalTargets: telegramDispatch.totalTargets,
        successCount: telegramDispatch.sentCount,
        deliveryResults: telegramDispatch.results,
        invalidIds: telegramDispatch.invalidIds,
        telegramError
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Send All Active Vacancies to Telegram (Chunked Broadcast)
  if (reqPath === '/api/send-all-vacancies-telegram' && req.method === 'POST') {
    const clientKey = `${req.socket?.remoteAddress || 'local'}:send-all-tg`;
    if (!checkRateLimit(clientKey, 10, 60000)) {
      sendJson(res, 429, { success: false, error: 'Rate limit exceeded for full Telegram broadcasts. Please wait a minute.' });
      return true;
    }
    try {
      const body = await readRequestBody(req);
      const out = await sendAllActiveVacanciesToTelegram({
        botToken: body.botToken,
        chatId: body.chatId,
        vacancies: Array.isArray(body.vacancies) && body.vacancies.length > 0 ? body.vacancies : null,
        profile: body.profile || null
      });
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
