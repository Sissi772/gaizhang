import fs from "node:fs";
import path from "node:path";
import { config, resolveWorkspace } from "./config.mjs";

const statePath = config.sealRequestStatePath
  ? path.resolve(config.sealRequestStatePath)
  : resolveWorkspace("work", "ae_bot_state.json");

export function readState() {
  if (!fs.existsSync(statePath)) {
    return { processedTriggerIds: [], startedTriggerIds: [], startNoticeSentKeys: [], acknowledgedTriggerIds: [], handledMessageIds: [], batches: [], pendingDrafts: [], recentMessages: [], queuedSealTriggers: [], completionSentTriggerIds: [], completionSentKeys: [], submissionNoticeKeys: [], sealRequests: [] };
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.processedTriggerIds ||= [];
  state.startedTriggerIds ||= [];
  state.startNoticeSentKeys ||= [];
  state.acknowledgedTriggerIds ||= [];
  state.handledMessageIds ||= [];
  state.batches ||= [];
  state.pendingDrafts ||= [];
  state.recentMessages ||= [];
  state.queuedSealTriggers ||= [];
  state.completionSentTriggerIds ||= [];
  state.completionSentKeys ||= [];
  state.submissionNoticeKeys ||= [];
  state.sealRequests ||= [];
  return state;
}

export function claimCompletion(triggerId, dedupeKey = triggerId) {
  const state = readState();
  if (state.completionSentTriggerIds.includes(triggerId) || state.completionSentKeys.includes(dedupeKey)) return false;
  const claimDir = resolveWorkspace("work", "completion-claims");
  fs.mkdirSync(claimDir, { recursive: true });
  const claimPath = `${claimDir}/${String(dedupeKey).replace(/[^A-Za-z0-9_.-]/g, "_")}.claim`;
  try {
    if (Date.now() - fs.statSync(claimPath).mtimeMs > 30 * 60 * 1000) fs.unlinkSync(claimPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    fs.writeFileSync(claimPath, new Date().toISOString(), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

export function markCompletionSent(triggerId, dedupeKey = triggerId) {
  const state = readState();
  if (!state.completionSentTriggerIds.includes(triggerId)) state.completionSentTriggerIds.push(triggerId);
  if (!state.completionSentKeys.includes(dedupeKey)) state.completionSentKeys.push(dedupeKey);
  writeState(state);
}

export function releaseCompletionClaim(dedupeKey) {
  const claimPath = `${resolveWorkspace("work", "completion-claims")}/${String(dedupeKey).replace(/[^A-Za-z0-9_.-]/g, "_")}.claim`;
  try { fs.unlinkSync(claimPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function claimFileLock(namespace, key) {
  const dir = resolveWorkspace("work", `${namespace}-claims`);
  fs.mkdirSync(dir, { recursive: true });
  const safeKey = String(key).replace(/[^A-Za-z0-9_.-]/g, "_");
  const claimPath = `${dir}/${safeKey}.claim`;
  // A crashed worker must not block the batch forever. Live workers refresh
  // their state files through the normal workflow, so only very old claims
  // are eligible for recovery.
  try {
    const ageMs = Date.now() - fs.statSync(claimPath).mtimeMs;
    if (ageMs > 30 * 60 * 1000) fs.unlinkSync(claimPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    fs.writeFileSync(claimPath, new Date().toISOString(), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

function releaseFileLock(namespace, key) {
  const safeKey = String(key).replace(/[^A-Za-z0-9_.-]/g, "_");
  const claimPath = `${resolveWorkspace("work", `${namespace}-claims`)}/${safeKey}.claim`;
  try { fs.unlinkSync(claimPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function claimSealCancellation(id) {
  return claimFileLock("seal-cancel", id);
}

export function releaseSealCancellation(id) {
  releaseFileLock("seal-cancel", id);
}

export function claimBatchLock(triggerId) {
  return claimFileLock("batch", triggerId);
}

export function releaseBatchLock(triggerId) {
  releaseFileLock("batch", triggerId);
}

export function claimSubmissionLock(triggerId) {
  return claimFileLock("submission", triggerId);
}

export function releaseSubmissionLock(triggerId) {
  releaseFileLock("submission", triggerId);
}

export function claimSubmissionNotice(key) {
  const state = readState();
  if (state.submissionNoticeKeys.includes(key)) return false;
  const dir = resolveWorkspace("work", "submission-notice-claims");
  fs.mkdirSync(dir, { recursive: true });
  const claimPath = `${dir}/${String(key).replace(/[^A-Za-z0-9_.-]/g, "_")}.claim`;
  try {
    if (Date.now() - fs.statSync(claimPath).mtimeMs > 30 * 60 * 1000) fs.unlinkSync(claimPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try { fs.writeFileSync(claimPath, new Date().toISOString(), { flag: "wx" }); return true; }
  catch (error) { if (error.code === "EEXIST") return false; throw error; }
}

export function markSubmissionNoticeSent(key) {
  const state = readState();
  if (!state.submissionNoticeKeys.includes(key)) state.submissionNoticeKeys.push(key);
  writeState(state);
}

export function writeState(state) {
  fs.mkdirSync(resolveWorkspace("work"), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
}

export function hasProcessed(triggerId) {
  return readState().processedTriggerIds.includes(triggerId);
}

export function unmarkProcessed(triggerId) {
  const state = readState();
  state.processedTriggerIds = state.processedTriggerIds.filter((id) => id !== triggerId);
  writeState(state);
}

export function hasStartedTrigger(triggerId) {
  return readState().startedTriggerIds.includes(triggerId);
}

export function claimStartNotice(triggerId, dedupeKey = triggerId) {
  const state = readState();
  if (state.startedTriggerIds.includes(triggerId) || state.startNoticeSentKeys.includes(dedupeKey)) return false;
  return claimFileLock("start-notice", dedupeKey);
}

export function markStartNoticeSent(triggerId, dedupeKey = triggerId) {
  const state = readState();
  if (!state.startedTriggerIds.includes(triggerId)) state.startedTriggerIds.push(triggerId);
  if (!state.startNoticeSentKeys.includes(dedupeKey)) state.startNoticeSentKeys.push(dedupeKey);
  writeState(state);
}

export function releaseStartNoticeClaim(dedupeKey) {
  releaseFileLock("start-notice", dedupeKey);
}

export function claimTriggerAcknowledgement(triggerId) {
  const state = readState();
  if (state.acknowledgedTriggerIds.includes(triggerId)) return false;
  const claimDir = resolveWorkspace("work", "trigger-ack-claims");
  fs.mkdirSync(claimDir, { recursive: true });
  const claimPath = `${claimDir}/${String(triggerId).replace(/[^A-Za-z0-9_.-]/g, "_")}.claim`;
  try {
    fs.writeFileSync(claimPath, new Date().toISOString(), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

export function markTriggerAcknowledged(triggerId) {
  const state = readState();
  if (!state.acknowledgedTriggerIds.includes(triggerId)) state.acknowledgedTriggerIds.push(triggerId);
  writeState(state);
}

export function releaseTriggerAcknowledgement(triggerId) {
  const claimPath = `${resolveWorkspace("work", "trigger-ack-claims")}/${String(triggerId).replace(/[^A-Za-z0-9_.-]/g, "_")}.claim`;
  try { fs.unlinkSync(claimPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function markStartedTrigger(triggerId) {
  const state = readState();
  if (!state.startedTriggerIds.includes(triggerId)) state.startedTriggerIds.push(triggerId);
  writeState(state);
}

export function hasHandled(messageId) {
  return readState().handledMessageIds.includes(messageId);
}

export function markHandled(messageId) {
  const state = readState();
  if (!state.handledMessageIds.includes(messageId)) state.handledMessageIds.push(messageId);
  writeState(state);
}

export function markBatch(batch) {
  const state = readState();
  if (!state.processedTriggerIds.includes(batch.triggerId)) {
    state.processedTriggerIds.push(batch.triggerId);
  }
  state.batches.push({ ...batch, recordedAt: new Date().toISOString() });
  for (const draft of batch.drafts || []) {
    if (!draft.draftId || draft.dryRun) continue;
    upsertPendingDraft(state, {
      draftId: draft.draftId,
      triggerId: batch.triggerId,
      sender: batch.sender,
      supplier: draft.supplier,
      files: draft.files,
      resultPath: draft.resultPath,
      commandPath: draft.commandPath,
      screenshotPath: draft.screenshotPath,
      status: draft.status || "waiting_confirm",
      requestNo: draft.requestNo || "",
      requestid: draft.requestid || "",
      createdAt: new Date().toISOString(),
    });
  }
  writeState(state);
}

export function pendingDrafts({ includeCreating = false } = {}) {
  const state = readState();
  let changed = false;
  for (const draft of state.pendingDrafts) {
    if (draft.status !== "creating" || !draft.resultPath || !fs.existsSync(draft.resultPath)) continue;
    try {
      const result = JSON.parse(fs.readFileSync(draft.resultPath, "utf8"));
      if (result.status === "waiting_confirm" || result.status === "submitted" || result.status === "failed") {
        Object.assign(draft, {
          status: result.status,
          attachments: result.attachments || [],
          operations: result.operations || [],
          url: result.url || draft.url || "",
          requestNo: result.requestNo || draft.requestNo || "",
          requestid: result.requestid || draft.requestid || "",
          error: result.error || draft.error || "",
        });
        changed = true;
      }
    } catch {
      // The child may still be writing the result file; retry on the next poll.
    }
  }
  if (changed) writeState(state);
  const statuses = includeCreating
    ? ["creating", "waiting_confirm", "submit_requested"]
    : ["waiting_confirm", "submit_requested"];
  return state.pendingDrafts.filter((draft) => statuses.includes(draft.status));
}

function upsertPendingDraft(state, draft) {
  const index = state.pendingDrafts.findIndex((item) => item.draftId === draft.draftId);
  if (index < 0) state.pendingDrafts.push(draft);
  else state.pendingDrafts[index] = { ...state.pendingDrafts[index], ...draft };
}

export function registerPendingDraft(draft) {
  const state = readState();
  upsertPendingDraft(state, { ...draft, status: draft.status || "creating", createdAt: draft.createdAt || new Date().toISOString() });
  writeState(state);
}

export function updatePendingDraft(draftId, updates) {
  const state = readState();
  const current = state.pendingDrafts.find((draft) => draft.draftId === draftId);
  if (current) Object.assign(current, updates);
  else upsertPendingDraft(state, { draftId, ...updates });
  writeState(state);
}

export function markDraftsSubmitRequested(draftIds, confirmMessageId) {
  const state = readState();
  for (const draft of state.pendingDrafts) {
    if (draftIds.includes(draft.draftId)) {
      draft.status = "submit_requested";
      draft.confirmMessageId = confirmMessageId;
      draft.submitRequestedAt = new Date().toISOString();
    }
  }
  writeState(state);
}

export function markDraftsSubmitted(draftIds, updates = {}) {
  const state = readState();
  for (const draft of state.pendingDrafts) {
    if (draftIds.includes(draft.draftId)) {
      draft.status = "submitted";
      draft.submittedAt = updates.submittedAt || new Date().toISOString();
      if (updates.requestNo) draft.requestNo = updates.requestNo;
      if (updates.requestid) draft.requestid = updates.requestid;
    }
  }
  writeState(state);
}

export function recordRecentMessage(message) {
  if (!message?.id) return;
  const state = readState();
  state.recentMessages = state.recentMessages.filter((item) => item.id !== message.id);
  state.recentMessages.push({
    id: message.id,
    text: message.text || "",
    sender: message.sender || "",
    senderName: message.senderName || "",
    sessionId: message.sessionId || "",
    timetag: Number(message.timetag || Date.now()),
    raw: message.raw || {},
  });
  const newest = Math.max(...state.recentMessages.map((item) => Number(item.timetag || 0)), Date.now());
  state.recentMessages = state.recentMessages
    .filter((item) => newest - Number(item.timetag || 0) <= 30 * 60 * 1000)
    .sort((a, b) => Number(a.timetag || 0) - Number(b.timetag || 0))
    .slice(-200);
  writeState(state);
}

export function upsertSealRequest(request) {
  const state = readState();
  const index = state.sealRequests.findIndex((item) => item.id === request.id);
  if (index < 0) state.sealRequests.push({ ...request });
  else state.sealRequests[index] = { ...state.sealRequests[index], ...request };
  state.sealRequests = state.sealRequests.filter((item) => item?.id).slice(-500);
  writeState(state);
  return state.sealRequests.find((item) => item.id === request.id);
}

export function getSealRequest(id) {
  return readState().sealRequests.find((item) => item.id === id) || null;
}

export function activeSealRequests(now = Date.now()) {
  return readState().sealRequests.filter(item => {
    if (item.status === "ready" || item.status === "writing") return true;
    const legacy = item.status === "waiting_files" || item.status === "waiting_duplicate_confirmation";
    return legacy && Number(item.deadlineAt || 0) >= now - 10 * 60 * 1000;
  });
}

export function updateSealRequest(id, updates) {
  const state = readState();
  const item = state.sealRequests.find((request) => request.id === id);
  if (!item) return null;
  Object.assign(item, updates);
  writeState(state);
  return item;
}

export function claimSealRequestRecord(id) {
  const request = getSealRequest(id);
  if (!request || request.recordedAt || request.status === "recorded") return false;
  return claimFileLock("seal-request-record", id);
}

export function releaseSealRequestRecord(id) {
  releaseFileLock("seal-request-record", id);
}

export function claimSealRequestNotice(id, noticeType) {
  const request = getSealRequest(id);
  if (!request) return false;
  const key = `${id}:${noticeType}`;
  if (request.notices?.[noticeType]) return false;
  return claimFileLock("seal-request-notice", key);
}

export function markSealRequestNoticeSent(id, noticeType) {
  const state = readState();
  const request = state.sealRequests.find((item) => item.id === id);
  if (!request) return;
  request.notices ||= {};
  request.notices[noticeType] = new Date().toISOString();
  writeState(state);
}

export function releaseSealRequestNotice(id, noticeType) {
  releaseFileLock("seal-request-notice", `${id}:${noticeType}`);
}
export function recentMessagesFor(anchor, windowMs = 10 * 60 * 1000) {
  return readState().recentMessages.filter((item) => {
    if (!item?.id || item.id === anchor.id) return false;
    return Math.abs(Number(item.timetag || 0) - Number(anchor.timetag || 0)) <= windowMs;
  });
}

export function queueSealTrigger(message, codes = []) {
  if (!message?.id) return;
  const state = readState();
  const existing = state.queuedSealTriggers.find((item) => item.id === message.id);
  const payload = {
    id: message.id,
    text: message.text || "",
    sender: message.sender || "",
    senderName: message.senderName || "",
    sessionId: message.sessionId || "",
    timetag: Number(message.timetag || Date.now()),
    codes: [...new Set(codes.filter(Boolean))],
    raw: message.raw || {},
    queuedAt: existing?.queuedAt || new Date().toISOString(),
    status: existing?.status || "queued",
  };
  if (existing) Object.assign(existing, payload);
  else state.queuedSealTriggers.push(payload);
  state.queuedSealTriggers = state.queuedSealTriggers
    .filter((item) => item?.id)
    .sort((a, b) => Number(a.timetag || 0) - Number(b.timetag || 0))
    .slice(-500);
  writeState(state);
}

export function queuedSealTriggers() {
  return readState().queuedSealTriggers.filter((item) => item.status !== "processed");
}

export function markQueuedSealTriggersProcessed(ids) {
  const idSet = new Set(ids);
  const state = readState();
  for (const item of state.queuedSealTriggers) {
    if (idSet.has(item.id)) {
      item.status = "processed";
      item.processedAt = new Date().toISOString();
    }
  }
  writeState(state);
}
