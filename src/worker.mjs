import path from "node:path";
import fs from "node:fs";
import { config } from "./config.mjs";
import { collectFileBatch, extractSealCodes, getContext, messageContainsKey, searchNearbyFileMessages } from "./messages.mjs";
import { claimBatchLock, claimStartNotice, claimSubmissionLock, hasProcessed, markBatch, markDraftsSubmitted, markDraftsSubmitRequested, markStartNoticeSent, pendingDrafts, readState, releaseBatchLock, releaseStartNoticeClaim, releaseSubmissionLock } from "./state.mjs";
import { downloadMessageFile } from "./downloader.mjs";
import { normalizeExcelIfNeeded, readCurrency, readSupplier } from "./excel.mjs";
import { createOaDraft } from "./oa.mjs";
import { ensureDraftSubmit } from "./oa.mjs";
import { sendTeamText } from "./notify.mjs";

function groupBySupplier(files) {
  const groups = new Map();
  for (const item of files) {
    const key = item.supplier || "UNKNOWN";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item.path);
  }
  return groups;
}

export async function processTrigger(anchor) {
  const existingDrafts = pendingDrafts().filter((draft) => draft.triggerId === anchor.id);
  if (existingDrafts.length) return processTriggerWithFileMessages(anchor, []);
  if (hasProcessed(anchor.id)) return { skipped: true, reason: "already processed", triggerId: anchor.id };
  console.log(`[ae-bot] trigger ${anchor.id}: fetching context`);
  const context = await getContext(anchor);
  let fileMessages = collectFileBatch(anchor, context);
  if (!fileMessages.length) fileMessages = await searchNearbyFileMessages(anchor);
  return processTriggerWithFileMessages(anchor, fileMessages);
}

export async function processTriggerWithFileMessages(anchor, fileMessages, options = {}) {
  // Recover an interrupted parent process without creating another OA request.
  const existingDrafts = pendingDrafts().filter((draft) => draft.triggerId === anchor.id);
  if (existingDrafts.length) {
    const previousBatch = [...readState().batches]
      .reverse()
      .find((batch) => batch.triggerId === anchor.id);
    if (previousBatch) return { ...previousBatch, status: "recovered_existing_draft" };
    return {
      triggerId: anchor.id,
      sender: anchor.sender,
      text: anchor.text,
      fileMessageIds: fileMessages.map((message) => message.id),
      files: fileMessages,
      drafts: existingDrafts,
      status: "recovered_existing_draft",
    };
  }
  if (hasProcessed(anchor.id)) return { skipped: true, reason: "already processed", triggerId: anchor.id };
  if (!claimBatchLock(anchor.id)) return { skipped: true, reason: "batch is already being processed", triggerId: anchor.id };
  try {
  if (!fileMessages.length) throw new Error(`没有找到与触发消息 MPC 单号匹配的文件。trigger=${anchor.id}`);
  const missingCodes = extractSealCodes(anchor.raw || anchor)
    .filter((code) => !fileMessages.some((message) => messageContainsKey(message, code)));
  if (missingCodes.length) throw new Error(`以下 MPC 单号没有精确匹配文件：${missingCodes.join("、")}`);
  console.log(`[ae-bot] trigger ${anchor.id}: matched files ${fileMessages.map((m) => m.id).join(", ")}`);
  if (!options.suppressStartNotice) {
    const startNoticeKey = options.startNoticeKey || anchor.id;
    if (claimStartNotice(anchor.id, startNoticeKey)) {
      try {
        await sendTeamText("小能手开始为您服务啦，请稍后");
        markStartNoticeSent(anchor.id, startNoticeKey);
      } catch (error) {
        releaseStartNoticeClaim(startNoticeKey);
        throw error;
      }
    }
  }

  const files = await Promise.all(fileMessages.map(async (message) => {
    console.log(`[ae-bot] trigger ${anchor.id}: downloading ${message.id}`);
    const localPath = await downloadMessageFile(message);
    const normalization = await normalizeExcelIfNeeded(localPath);
    const processingPath = normalization.normalizedPath || localPath;
    const supplier = await readSupplier(processingPath);
    if (!supplier) throw new Error(`无法从文件识别供应商名称：${path.basename(localPath)}`);
    const currency = await readCurrency(processingPath);
    if (!currency) throw new Error(`无法从文件识别币种：${path.basename(localPath)}`);
    return { path: processingPath, sourcePath: localPath, supplier, currency, sourceMessageId: message.id, normalization };
  }));

  const drafts = [];
  for (const [supplier, paths] of groupBySupplier(files)) {
    if (supplier === "UNKNOWN") throw new Error("供应商名称为空，停止建 OA");
    if (config.dryRun) {
      drafts.push({ supplier, files: paths, dryRun: true });
    } else {
      console.log(`[ae-bot] trigger ${anchor.id}: creating OA draft for ${supplier}`);
      const result = await createOaDraft({ supplier, files: paths, triggerId: anchor.id, waitForConfirm: !options.autoSubmit });
      drafts.push({
        supplier,
        files: paths,
        fileDetails: files.filter((file) => paths.includes(file.path)),
        ...result,
      });
    }
  }

  const batch = {
    triggerId: anchor.id,
    sender: anchor.sender,
    text: anchor.text,
    fileMessageIds: fileMessages.map((m) => m.id),
    files,
    drafts,
    status: config.dryRun ? "dry_run" : "uploaded_to_oa",
  };
  markBatch(batch);
  return batch;
  } finally {
    releaseBatchLock(anchor.id);
  }
}

export function completionMessage(batch) {
  const lines = ["已输入完成。", "", "已在 OA 页面完成填写和附件上传，尚未提交。"];
  for (const draft of batch.drafts || []) {
    lines.push("");
    lines.push(`盖章主体：${draft.supplier}`);
    lines.push(`文件数量：${(draft.files || []).length}`);
    lines.push(`文件名称：${(draft.files || []).map((file) => path.basename(file)).join("、")}`);
    for (const file of draft.fileDetails || []) {
      lines.push(`- ${path.basename(file.path)}：币种 ${file.currency || "未识别"}`);
    }
    if (draft.operations?.length) {
      lines.push("");
      lines.push("页面已填写内容：");
      for (const op of draft.operations) lines.push(`- ${op}`);
    }
    for (const file of draft.fileDetails || []) {
      if (!file.normalization?.normalized) continue;
      lines.push("");
      lines.push(`超限文件处理：${path.basename(file.path)}`);
      lines.push(`- 原文件合计金额：${file.normalization.originalTotal}`);
      lines.push(`- 仅保留 Sheet1 后合计金额：${file.normalization.reducedTotal}`);
      lines.push("- 金额核验：一致；已保留 Sheet1 原有格式和当前数值。");
    }
    if (draft.screenshotPath) {
      lines.push("");
      lines.push("截图：见下一条图片。");
    }
  }
  lines.push("");
  lines.push("确认无误后请 AE老师 回复：@盖章小能手 确认提交");
  return lines.join("\n");
}

export function completionDedupeKey(batch) {
  const files = (batch.drafts || []).flatMap((draft) => draft.files || [])
    .map((file) => path.basename(file))
    .sort();
  return files.length ? `files:${files.join("|")}` : `trigger:${batch.triggerId}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonIfExists(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function waitForSubmittedDrafts(drafts, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const results = drafts.map((draft) => ({ draft, result: readJsonIfExists(draft.resultPath) }));
    const submitted = results.filter((item) => item.result?.status === "submitted");
    if (submitted.length === drafts.length) return submitted;
    const failed = results.find((item) => item.result?.status === "failed");
    if (failed) throw new Error(failed.result.error || `OA submit failed for ${failed.draft.draftId}`);
    await sleep(2000);
  }
  return [];
}

export async function requestSubmit(confirmMessage) {
  return requestSubmitForTrigger({ confirmMessage });
}

export async function requestSubmitForTrigger({ confirmMessage, triggerId } = {}) {
  const allDrafts = triggerId
    ? pendingDrafts().filter((draft) => draft.triggerId === triggerId)
    : pendingDrafts();
  if (!allDrafts.length) return { ok: false, message: "当前没有等待确认提交的 OA 草稿。" };
  // A confirmation belongs to the newest unsubmitted batch. Older drafts must
  // not be retried together with it, otherwise one stale OA page can block the
  // valid batch.
  const triggerIds = [...new Set(allDrafts.map((draft) => draft.triggerId).filter(Boolean))];
  if (triggerIds.length !== 1) {
    return { ok: false, message: "存在多个待确认的 OA 草稿，已暂停，避免把确认提交到错误单据。" };
  }
  const newest = [...allDrafts].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  const drafts = allDrafts.filter((draft) => draft.triggerId === newest.triggerId);
  if (!claimSubmissionLock(newest.triggerId)) {
    return { ok: false, message: "该 OA 草稿正在由另一条确认消息处理，已避免重复提交。" };
  }
  try {
  for (const draft of drafts) {
    ensureDraftSubmit(draft, confirmMessage?.id || `auto-submit-${draft.triggerId || draft.draftId}`);
  }
  markDraftsSubmitRequested(drafts.map((draft) => draft.draftId), confirmMessage?.id || `auto-submit-${newest.triggerId || newest.draftId}`);
  const submitted = await waitForSubmittedDrafts(drafts);
  if (!submitted.length) return { ok: false, message: "提交确认已记录，仍在等待 OA 页面完成提交。" };
  for (const item of submitted) {
    markDraftsSubmitted([item.draft.draftId], {
      submittedAt: item.result.submittedAt,
      requestNo: item.result.requestNo,
      requestid: item.result.requestid,
    });
  }
  const lines = ["已提交。"];
  for (const item of submitted) {
    const fileNames = (item.result.attachments || [])
      .map((attachment) => attachment.name || path.basename(attachment.file || ""))
      .filter(Boolean)
      .join("、");
    if (item.result.requestNo) lines.push(`OA 单据编号：${item.result.requestNo}`);
    if (item.result.requestid) lines.push(`requestid：${item.result.requestid}`);
    if (fileNames) lines.push(`文件：${fileNames}`);
  }
  return {
    ok: true,
    noticeKey: submitted.map((item) => item.result.requestid || item.result.requestNo || item.draft.draftId).sort().join("|") || drafts.map((draft) => draft.draftId).sort().join("|"),
    message: lines.join("\n"),
  };
  } finally {
    releaseSubmissionLock(newest.triggerId);
  }
}
