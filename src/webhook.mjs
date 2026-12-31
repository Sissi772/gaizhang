import { isCancellation, cancelSealRequest, privateRequestId } from "./sealCancel.mjs";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";
import {
  collectFileBatch,
  extractSealCodes,
  isConfirmSubmitTrigger,
  isFileLike,
  isOaGroup,
  hasUrgentSealKeywords,
  isPrivateReceiver,
  isSealTrigger,
  registrationCommand,
  needsPrivateWakeHint,
  isUrgentSealTrigger,
  messageContainsAnyKey,
  normalizeMessage,
  sortBySealCodeOrder,
} from "./messages.mjs";
import { completionDedupeKey, completionMessage, processTrigger, processTriggerWithFileMessages, requestSubmit } from "./worker.mjs";
import { hasHandled, markHandled, recentMessagesFor, recordRecentMessage, queueSealTrigger, claimCompletion, markCompletionSent, releaseCompletionClaim, claimTriggerAcknowledgement, markTriggerAcknowledged, releaseTriggerAcknowledgement, claimSubmissionNotice, markSubmissionNoticeSent, claimSealRequestNotice, markSealRequestNoticeSent, releaseSealRequestNotice } from "./state.mjs";
import { sendTeamImage, sendTeamText } from "./notify.mjs";
import { createSealRequest, lookupInlineFile, formatSealRequestFeedback, restoreSealRequestSchedules, scheduleSealRequest } from "./sealRequest.mjs";
import { downloadMessageFile } from "./downloader.mjs";

// Production services can opt in explicitly even when the inherited environment is in preview mode.
const liveTable = process.argv.includes("--live-table");
if (liveTable) {
  config.sealTable.enabled = true;
  config.sealTable.dryRun = false;
}

const scheduledTriggers = new Set();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk.toString("utf8")));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function messageFromPayload(payload) {
  return payload.eventData || payload.message || payload.data?.message || payload.data || payload;
}

function appendLog(message, extra) {
  const line = `${new Date().toISOString()} ${extra === undefined ? message : `${message} ${JSON.stringify(extra)}`}\n`;
  const candidates = [
    path.join(config.workspace, "work", "ae-webhook.log"),
    path.join(process.cwd(), "work", "ae-webhook.log"),
  ];
  for (const file of candidates) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line, "utf8");
      return;
    } catch {
      // Logging must never crash the webhook; try next path, then stderr.
    }
  }
  try {
    process.stderr.write(line);
  } catch {
    // ignore logging failures
  }
}

function summarizeIncoming(payload, rawMessage) {
  const message = rawMessage || {};
  const sessionId = message.session_id || message.sessionId || message.nto || message.to || message.tid || "";
  const text = String(message.notify || message.context || message.text || message.msg || message.content || message.fileInfo?.name || "");
  return {
    eventType: payload.eventType || payload.event_type || payload.data?.eventType || payload.eventData?.eventType || "",
    uuid: message.uuid || message.msg_id || message.msgId || message.id || message.messageId || "",
    sessionId,
    msgType: message.msgType || message.msg_type || "",
    from: message.from || message.nfrom || message.fromUid || message.senderUid || message.uid || "",
    fileName: message.fileInfo?.name || message.quoteInfo?.fileName || "",
    fileIdPresent: Boolean(message.fileInfo?.fileId || message.quoteInfo?.fileId || message.fileId),
    textPreview: text.replace(/\s+/g, " ").slice(0, 120),
  };
}

async function handleCancellation(message) {
  if (!claimTriggerAcknowledgement(message.id)) return;
  let reply;
  try {
    reply = await cancelSealRequest(message);
  } catch (error) {
    appendLog("SEAL_CANCEL_FAILED", { id: message.id, reason: error.message.split(":")[0].slice(0, 80) });
    reply = "暂时无法确认取消结果，请联系李卓军核对。";
  }
  try {
    await sendTeamText(reply, message.isPrivate ? message.sender : message.sessionId);
    markTriggerAcknowledged(message.id);
  } catch (error) {
    releaseTriggerAcknowledgement(message.id);
    appendLog("SEAL_CANCEL_REPLY_FAILED", { id: message.id });
  }
}

async function handleRegistrationMessage(message) {
  if (isCancellation(message)) {
    // The SDK callback must return before the CLI search and readback finish.
    void handleCancellation(message).catch(() => appendLog("SEAL_CANCEL_ERROR", { id: message.id }));
    return;
  }
  if (hasUrgentSealKeywords(message.raw)) return sendRegistrationReply(message);
  const command = registrationCommand(message);
  if (command === null) {
    if (needsPrivateWakeHint(message)) {
      return sendRegistrationReply(message, "私聊登记请以“盖章小能手”开头，填写客户和文件类型。");
    }
    return;
  }
  if (command.includes("加急")) return sendRegistrationReply(message);
  const request = createSealRequest(message, command);
  if (request.needsFileLookup && !message.isPrivate && message.timetag && message.sender) {
    // Keep the local SDK callback responsive while the search index catches up.
    if (!pendingFileChecks.has(message.id)) {
      pendingFileChecks.add(message.id);
      void checkGroupFile(message, command, request.error).finally(() => pendingFileChecks.delete(message.id));
    }
    return;
  }
  return finishRegistration(message, request);
}

const pendingFileChecks = new Set();

async function checkGroupFile(message, command, missingFieldsReply) {
  try {
    const match = await lookupInlineFile(message);
    if (!match) return sendRegistrationReply(message, missingFieldsReply);
    const request = createSealRequest(message, command, match.files);
    return finishRegistration(message, request);
  } catch (error) {
    appendLog("SEAL_INLINE_FILE_CHECK_FAILED", { id: message.id, reason: error.message.split(":")[0].slice(0, 80) });
    return sendRegistrationReply(message, missingFieldsReply);
  }
}

function finishRegistration(message, request) {
  if (request.error) return sendRegistrationReply(message, request.error);
  if (request.status === "ready") scheduleSealRequest(request, { onComplete: handleSealRequestCompletion });
}

async function sendRegistrationReply(message, reply = "加急盖章请直接联系李卓军") {
  const ackId = !message.isPrivate && isOaGroup(message) ? `registration-${message.id}` : message.id;
  if (!claimTriggerAcknowledgement(ackId)) return;
  try {
    await sendTeamText(reply, message.isPrivate ? message.sender : message.sessionId);
    markTriggerAcknowledged(ackId);
  } catch (error) {
    releaseTriggerAcknowledgement(ackId);
    appendLog("SEAL_REPLY_FAILED", { triggerId: message.id, error: error.message });
  }
}

async function quietSend(text) {
  try {
    await sendTeamText(text);
    return true;
  } catch (error) {
    appendLog("SEND_FAILED", { error: error.message });
    return false;
  }
}

async function quietSendTo(text, receiver) {
  try {
    await sendTeamText(text, receiver);
    return true;
  } catch (error) {
    appendLog("SEND_FAILED", { receiver, error: error.message });
    return false;
  }
}

async function sendSealRequestNoticeOnce(requestId, noticeType, text, receiver) {
  if (!claimSealRequestNotice(requestId, noticeType)) return false;
  try {
    const sent = await quietSendTo(text, receiver);
    if (!sent) throw new Error("seal request notice send failed");
    markSealRequestNoticeSent(requestId, noticeType);
    return true;
  } catch (error) {
    releaseSealRequestNotice(requestId, noticeType);
    throw error;
  }
}

async function handleSealRequestCompletion(event) {
  const request = event.request;
  if (!request) return;
  const receiver = request.isPrivate ? request.sender : request.groupId;
  if (request.isPrivate && !isPrivateReceiver(receiver)) throw new Error("Invalid private receiver");
  const result = event.result || {};
  await sendSealRequestNoticeOnce(
    event.request.id,
    "recorded",
    formatSealRequestFeedback({ rows: event.rows || [], dryRun: Boolean(result.dryRun), disabled: Boolean(result.disabled) }),
    receiver,
  );
}

async function quietSendImage(imagePath) {
  try {
    await sendTeamImage(imagePath);
  } catch (error) {
    appendLog("SEND_IMAGE_FAILED", { imagePath, error: error.message });
  }
}

async function cacheIncomingFile(message) {
  try {
    const filePath = await downloadMessageFile(message);
    appendLog("FILE_CACHED", { messageId: message.id, filePath });
  } catch (error) {
    appendLog("FILE_CACHE_FAILED", { messageId: message.id, error: error.message });
  }
}

function collectCachedBatch(anchor) {
  const keys = extractSealCodes(anchor.raw || anchor);
  const cached = recentMessagesFor(anchor).filter(isOaGroup);
  const batch = collectFileBatch(anchor, [...cached, anchor]);
  if (batch.length) return batch;
  const sorted = cached.filter((message) => isFileLike(message.raw)).sort((a, b) => {
    if (keys.length && !messageContainsAnyKey(a, keys)) return 1;
    if (keys.length && !messageContainsAnyKey(b, keys)) return -1;
    const distance = Math.abs(a.timetag - anchor.timetag) - Math.abs(b.timetag - anchor.timetag);
    return distance || a.timetag - b.timetag;
  }).filter((message) => !keys.length || messageContainsAnyKey(message, keys));
  return sortBySealCodeOrder(sorted, keys);
}

function scheduleTrigger(anchor) {
  scheduledTriggers.add(anchor.id);
  setTimeout(async () => {
    try {
      const fileMessages = collectCachedBatch(anchor);
      const result = fileMessages.length
        ? await processTriggerWithFileMessages(anchor, fileMessages)
        : await processTrigger(anchor);
      if (!result.skipped) {
        const dedupeKey = completionDedupeKey(result);
        if (claimCompletion(result.triggerId, dedupeKey)) {
          try {
            const sent = await quietSend(completionMessage(result));
            if (!sent) throw new Error("completion text send failed");
            for (const draft of result.drafts || []) {
              if (draft.screenshotPath) await quietSendImage(draft.screenshotPath);
            }
            markCompletionSent(result.triggerId, dedupeKey);
            markHandled(anchor.id);
          } catch (error) {
            releaseCompletionClaim(dedupeKey);
            throw error;
          }
        }
      }
    } catch (error) {
      appendLog("TRIGGER_FAILED", { triggerId: anchor.id, error: error.stack || error.message });
    } finally {
      scheduledTriggers.delete(anchor.id);
    }
  }, 8000);
}

async function handleOaMessage(message) {
  const raw = message.raw;
  const urgentReply = hasUrgentSealKeywords(raw);
  if (urgentReply && !config.sealTable.enabled) await sendRegistrationReply(message);
  recordRecentMessage(message);
  if (isFileLike(raw)) void cacheIncomingFile(message);
  if (isConfirmSubmitTrigger(raw)) {
    if (hasHandled(message.id)) return;
    const result = await requestSubmit(message);
    if (result.ok && claimSubmissionNotice(result.noticeKey)) {
      const sent = await quietSend(result.message);
      if (sent) markSubmissionNoticeSent(result.noticeKey);
    }
    if (result.ok) markHandled(message.id);
    return;
  }
  if (!isSealTrigger(raw)) return;
  if (isUrgentSealTrigger(raw)) {
    if (!hasHandled(message.id) && !scheduledTriggers.has(message.id)) scheduleTrigger(message);
    return;
  }
  queueSealTrigger(message, extractSealCodes(raw));
  if (urgentReply || !claimTriggerAcknowledgement(message.id)) return;
  try {
    await sendTeamText("稍等哦，当晚六点提交");
    markTriggerAcknowledged(message.id);
  } catch (error) {
    releaseTriggerAcknowledgement(message.id);
    appendLog("TRIGGER_ACK_FAILED", { triggerId: message.id, error: error.message });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method !== "POST") {
    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    res.writeHead(200).end(requestUrl.searchParams.get("nonce") || "ok");
    return;
  }
  try {
    const payload = JSON.parse(await readBody(req));
    const rawMessage = messageFromPayload(payload);
    const message = normalizeMessage(rawMessage);
    // Only the dedicated local SDK callback marks a DM. Its sessionId may
    // identify the bot itself and is never suitable as a reply address.
    if (payload.channel === "private") {
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress);
      const allowed = local && config.privateSealEnabled && config.sealTable.enabled &&
        Boolean(message.id) && isPrivateReceiver(message.sender);
      if (allowed) {
        message.isPrivate = true;
        message.id = privateRequestId(message.sender, message.id);
        appendLog("PRIVATE_EVENT", { id: message.id, msgType: rawMessage.msgType });
        await handleRegistrationMessage(message);
      } else if (local) {
        appendLog("PRIVATE_EVENT_IGNORED", {
          privateEnabled: config.privateSealEnabled, tableEnabled: config.sealTable.enabled,
          hasId: Boolean(message.id), validSender: isPrivateReceiver(message.sender),
        });
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ignored: !allowed }));
      return;
    }
    appendLog("REQUEST_RECEIVED", summarizeIncoming(payload, rawMessage));
    if (!message.id) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ignored: true }));
      return;
    }
    const group = String(message.sessionId || "").trim();
    if (!group) {
      res.writeHead(200).end(JSON.stringify({ ok: true, ignored: true }));
      return;
    }
    const tasks = [];
    const aeGroup = isOaGroup(message);
    const cancellation = isCancellation(message);
    // Existing production installations use the MPC batch for AE table writes.
    // --live-table selects the interactive writer. Both paths accept cancellations.
    if (config.sealTable.enabled && (!aeGroup || cancellation || liveTable || config.sealTable.dryRun)) {
      tasks.push(handleRegistrationMessage(message));
    }
    if (aeGroup && !cancellation) tasks.push(handleOaMessage(message));
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === "rejected") appendLog("REQUEST_FAILED", { id: message.id, error: result.reason?.message });
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  } catch (error) {
    appendLog("REQUEST_FAILED", { error: error.stack || error.message });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  }
});

if (config.sealTable.enabled) {
  restoreSealRequestSchedules({ onComplete: handleSealRequestCompletion });
  if (config.privateSealEnabled) {
    restoreSealRequestSchedules({ onComplete: handleSealRequestCompletion, isPrivate: true });
  }
} else {
  console.warn("[ae-bot] 登记未启用，请检查 SEAL_TABLE_ENABLED");
}

const port = config.webhookPort;
server.listen(port, () => {
  console.log(`[ae-bot] webhook listening on http://127.0.0.1:${port}`);
  const mode = !config.sealTable.enabled ? "disabled" : config.sealTable.dryRun ? "preview" : "live";
  console.log(`[ae-bot] sealTable=${mode}`);
  console.log(`[ae-bot] appId=${config.popoApp.id || "(unset)"}`);
});
