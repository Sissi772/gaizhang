import { config } from "./config.mjs";
import {
  collectFileBatch,
  extractSealCodes,
  getContext,
  isOaGroup,
  isUrgentSealTrigger,
  searchNearbyFileMessages,
  searchRecentSealTriggers,
  searchRecentConfirmTriggers,
} from "./messages.mjs";
import { hasHandled, markHandled, readState, queuedSealTriggers, markQueuedSealTriggersProcessed, claimCompletion, markCompletionSent, releaseCompletionClaim, claimSubmissionNotice, markSubmissionNoticeSent } from "./state.mjs";
import { sendTeamText } from "./notify.mjs";
import { sendTeamImage } from "./notify.mjs";
import { completionDedupeKey, completionMessage, processTrigger, processTriggerWithFileMessages, requestSubmitForTrigger } from "./worker.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function getAeReceiverStatus(port = config.webhookPort, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: "/", timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk.toString("utf8")));
      res.on("end", () => {
        const trimmed = body.trim();
        resolve({
          // The callback endpoint may echo a POPO challenge value on GET;
          // HTTP 200 is sufficient to prove the receiver is listening.
          online: res.statusCode === 200,
          statusCode: res.statusCode,
          bodyPreview: trimmed.slice(0, 80).replace(/\s+/g, " "),
        });
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ online: false, error: "timeout" });
    });
    req.on("error", (error) => resolve({ online: false, error: error.message }));
  });
}

async function ensureAeReceiver() {
  const before = await getAeReceiverStatus();
  if (before.online) return before;
  const entry = fileURLToPath(new URL("./webhook.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: config.workspace,
    windowsHide: true,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  return getAeReceiverStatus();
}

function shanghaiDate(timestamp) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp));
}

function isDailyBatchWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
  return value("hour") === 18 && value("minute") >= 0 && value("minute") < 15;
}

function isTodayInShanghai(message, now = Date.now()) {
  return shanghaiDate(message.timetag) === shanghaiDate(now);
}

function shouldProcessTrigger(trigger, { forceDaily = false } = {}) {
  if (isUrgentSealTrigger(trigger.raw || trigger)) return true;
  return (forceDaily || isDailyBatchWindow()) && isTodayInShanghai(trigger);
}

function localFileMessageForCode(code, anchor) {
  const directories = [
    path.join(os.homedir(), "Documents", "我的POPO"),
    path.join(config.workspace, "outputs"),
    path.join(config.workspace, "outputs", "normalized"),
  ];
  const matches = [];
  for (const directory of directories) {
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/\.xls[xm]?$/i.test(entry.name)) continue;
      if (!entry.name.includes(String(code))) continue;
      matches.push(path.join(directory, entry.name));
    }
  }
  let unique = [...new Set(matches)];
  if (unique.length > 1) {
    const normalized = unique.filter((file) => file.includes(`${path.sep}normalized${path.sep}`));
    if (normalized.length === 1) unique = normalized;
  }
  if (unique.length > 1 && new Set(unique.map((file) => path.basename(file))).size === 1) {
    const popoOriginal = unique.find((file) => file.includes(`${path.sep}Documents${path.sep}我的POPO${path.sep}`));
    unique = [popoOriginal || unique[0]];
  }
  if (unique.length > 1) {
    throw new Error(`MPC ${code} 在本地找到多份 Excel，已暂停避免误传：${unique.map((file) => path.basename(file)).join("、")}`);
  }
  if (!unique.length) return null;
  const fileName = path.basename(unique[0]);
  return {
    id: `local-${code}-${fileName}`,
    sender: anchor.sender,
    text: fileName,
    timetag: Number(anchor.timetag || Date.now()),
    raw: { name: fileName, context: fileName, localPath: unique[0] },
  };
}

function hasDownloadableFileId(message) {
  const raw = message.raw || {};
  return Boolean(raw.fileInfo?.fileId || raw.quoteInfo?.fileId || raw.fileId || raw.fileID || raw.fid || raw.ufid || raw.localPath);
}

async function processDailyBatch(triggers, now = Date.now()) {
  const fileMessages = new Map();
  const codes = [];
  const resolved = await Promise.all(triggers.map(async (trigger) => {
    const context = await getContext(trigger);
    let matched = collectFileBatch(trigger, context);
    if (!matched.length) matched = await searchNearbyFileMessages(trigger);
    if (!matched.length) {
      matched = extractSealCodes(trigger.raw || trigger)
        .map((code) => localFileMessageForCode(code, trigger))
        .filter(Boolean);
    } else {
      const codes = extractSealCodes(trigger.raw || trigger);
      matched = matched.map((message) => {
        if (hasDownloadableFileId(message)) return message;
        const code = codes.find((item) => String(message.id).includes(item) || JSON.stringify(message).includes(item));
        return code ? localFileMessageForCode(code, trigger) || message : message;
      });
    }
    if (!matched.length) throw new Error(`未找到今日触发消息 ${trigger.id} 对应的文件`);
    return { matched, codes: extractSealCodes(trigger.raw || trigger) };
  }));
  for (const item of resolved) {
    for (const file of item.matched) fileMessages.set(file.id, file);
    codes.push(...item.codes);
  }
  const uniqueCodes = [...new Set(codes)];
  const anchor = {
    id: `daily-${shanghaiDate(now)}`,
    sender: "daily-batch",
    text: `@${config.botName} 盖章 ${uniqueCodes.join("、")}`,
    timetag: Date.now(),
    raw: { content: `@${config.botName} 盖章 ${uniqueCodes.join("、")}` },
  };
  const result = await processTriggerWithFileMessages(anchor, [...fileMessages.values()], {
    suppressStartNotice: true,
    startNoticeKey: `daily:${shanghaiDate(now)}`,
  });
  return result;
}

function normalizeQueuedTrigger(trigger) {
  return {
    id: trigger.id,
    text: trigger.text || "",
    sender: trigger.sender || "",
    timetag: Number(trigger.timetag || Date.now()),
    raw: trigger.raw || { content: trigger.text || "" },
  };
}

function uniqueDailyTriggers(triggers) {
  const byCodeSet = new Map();
  const duplicateIds = [];
  for (const trigger of triggers) {
    const codes = extractSealCodes(trigger.raw || trigger);
    const key = codes.length ? codes.join("|") : trigger.id;
    if (byCodeSet.has(key)) {
      duplicateIds.push(trigger.id);
      continue;
    }
    byCodeSet.set(key, trigger);
  }
  return { triggers: [...byCodeSet.values()], duplicateIds };
}

let tickRunning = false;

async function tick() {
  if (tickRunning) {
    console.log("[ae-bot] previous poll is still running; skip overlapping tick");
    return;
  }
  tickRunning = true;
  try {
    await runTick();
  } finally {
    tickRunning = false;
  }
}

async function runTick() {
  const forceDaily = process.argv.includes("--daily-now");
  const forceCodesArg = process.argv.find((arg) => arg.startsWith("--codes="));
  const forceCodes = forceCodesArg
    ? forceCodesArg.slice("--codes=".length).split(/[,、，]/).map((item) => item.trim()).filter(Boolean)
    : [];
  const forcedSpecificCodes = forceDaily && forceCodes.length > 0;
  const receiverStatus = await ensureAeReceiver();
  const cachedCount = readState().recentMessages.length;
  if (!receiverStatus.online) {
    const detail = receiverStatus.error
      ? ` (${receiverStatus.error})`
      : ` (HTTP ${receiverStatus.statusCode}, body=${JSON.stringify(receiverStatus.bodyPreview)})`;
    console.warn(`[ae-bot] AE robot event receiver is not online at 127.0.0.1:${config.webhookPort}${detail}; historical POPO messages cannot be recovered without cached robot events`);
  }
  if (!cachedCount) {
    console.warn("[ae-bot] robot event cache is empty; poll can only process events already received through the robot subscription path");
  }
  const [triggers, confirms] = await Promise.all([
    searchRecentSealTriggers(),
    searchRecentConfirmTriggers(),
  ]);
  console.log(`[ae-bot] cached trigger candidates: ${triggers.length}`);
  const queuedTriggers = queuedSealTriggers().filter(isOaGroup).map(normalizeQueuedTrigger);
  const triggerMap = new Map();
  for (const trigger of [...queuedTriggers, ...triggers]) triggerMap.set(trigger.id, trigger);
  const allTriggers = [...triggerMap.values()];
  const dailySelection = (forceDaily || forcedSpecificCodes || isDailyBatchWindow())
    ? uniqueDailyTriggers(allTriggers.filter((trigger) => {
      if (hasHandled(trigger.id) || isUrgentSealTrigger(trigger.raw || trigger) || !isTodayInShanghai(trigger)) return false;
      if (!forcedSpecificCodes) return true;
      const codes = extractSealCodes(trigger.raw || trigger);
      return codes.length > 0 && codes.every((code) => forceCodes.includes(code));
    }))
    : { triggers: [], duplicateIds: [] };
  const dailyTriggers = dailySelection.triggers;
  if (dailySelection.duplicateIds.length) {
    console.log(`[ae-bot] duplicate daily triggers ignored: ${dailySelection.duplicateIds.join(", ")}`);
  }
  if (dailyTriggers.length) {
    console.log(`[ae-bot] daily trigger candidates: ${dailyTriggers.map((trigger) => `${trigger.id}:${extractSealCodes(trigger.raw || trigger).join("、")}`).join("; ")}`);
  }
  if (dailyTriggers.length) {
    try {
      const result = await processDailyBatch(dailyTriggers);
      if (!result.skipped) {
        console.log(`[ae-bot] processed daily batch ${result.triggerId}; uploaded to OA, auto-submitting`);
        const submitResult = await requestSubmitForTrigger({
          confirmMessage: { id: `auto-submit-${result.triggerId}` },
          triggerId: result.triggerId,
        });
        if (submitResult.ok) {
          if (claimSubmissionNotice(submitResult.noticeKey)) {
            await sendTeamText(submitResult.message);
            markSubmissionNoticeSent(submitResult.noticeKey);
          }
          for (const trigger of dailyTriggers) markHandled(trigger.id);
          for (const id of dailySelection.duplicateIds) markHandled(id);
          markQueuedSealTriggersProcessed([...dailyTriggers.map((trigger) => trigger.id), ...dailySelection.duplicateIds]);
        } else {
          console.error(`[ae-bot] daily auto-submit pending: ${submitResult.message}`);
        }
      }    } catch (error) {
      console.error(`[ae-bot] paused on daily batch: ${error.message}`);
    }
  }
  if (!forcedSpecificCodes && !isDailyBatchWindow()) {
    for (const trigger of allTriggers.reverse()) {
      if (hasHandled(trigger.id)) continue;
      if (dailyTriggers.some((item) => item.id === trigger.id)) continue;
      if (!shouldProcessTrigger(trigger, { forceDaily })) {
        console.log(`[ae-bot] deferred normal trigger ${trigger.id} until today's 18:00 batch`);
        continue;
      }
      try {
        const result = await processTrigger(trigger);
        if (!result.skipped) {
          console.log(`[ae-bot] processed ${trigger.id}`);
          const dedupeKey = completionDedupeKey(result);
          if (claimCompletion(result.triggerId, dedupeKey)) {
            try {
              await sendTeamText(completionMessage(result));
              for (const draft of result.drafts || []) {
                if (draft.screenshotPath) await sendTeamImage(draft.screenshotPath).catch((error) => {
                  console.error(`[ae-bot] screenshot send failed: ${error.message}`);
                });
              }
              markCompletionSent(result.triggerId, dedupeKey);
              markHandled(trigger.id);
            } catch (error) {
              releaseCompletionClaim(dedupeKey);
              throw error;
            }
          }
        }
      } catch (error) {
        console.error(`[ae-bot] paused on ${trigger.id}: ${error.message}`);
      }
    }
  }

  console.log(`[ae-bot] cached confirm candidates: ${confirms.length}`);
  for (const confirm of confirms.reverse()) {
    if (hasHandled(confirm.id)) continue;
    console.log(`[ae-bot] ignored confirm ${confirm.id}: ordinary submission is only allowed for today's 18:00 batch`);
    markHandled(confirm.id);
  }
}

console.log(`[ae-bot] scanning cached robot events for ${config.groupName}/${config.groupTid}, interval=${config.pollIntervalMs}ms`);
await tick();
if (process.argv.includes("--once")) {
  console.log("[ae-bot] one-shot tick complete");
} else {
  setInterval(() => tick().catch((error) => console.error(`[ae-bot] tick failed: ${error.stack || error.message}`)), config.pollIntervalMs);
}



