import { config } from "./config.mjs";
import { sealPlainText, registrationCommand, commandTextAfterMention, extractAttachedFiles, isFileLike, normalizeMessage, isSealMention } from "./messages.mjs";
import { unwrapFabric } from "./json.mjs";
import { invokePopoTool } from "./popoTool.mjs";
import {
  activeSealRequests,
  claimSealRequestRecord,
  getSealRequest,
  readState,
  releaseSealRequestRecord,
  updateSealRequest,
  upsertSealRequest,
} from "./state.mjs";
import { createSealRecords, getSalesOptions } from "./sealTable.mjs";

const documentTypeTerms = [
  "报价单", "结算单", "对账函", "合同书", "合同", "协议书", "协议", "发票", "收据",
  "授权书", "委托书", "证明", "确认单", "订单", "采购单", "付款单", "收款单",
  "invoice", "quotation", "quote", "statement", "agreement", "contract", "purchase order", "po",
];

const senderNameCache = new Map();
// The SDK may deliver an attachment before its command. Keep only metadata,
// and only match files whose POPO timestamp is inside that command's window.
const earlyPrivateFiles = new Map();

function rememberPrivateFile(message) {
  if (!message.sender || !message.timetag || earlyPrivateFiles.has(message.id)) return;
  const files = registrationFiles(message.raw);
  if (!files.length) return;
  const { id, sender, timetag } = message;
  const entry = { id, sender, timetag, files };
  if (earlyPrivateFiles.size >= 500) earlyPrivateFiles.delete(earlyPrivateFiles.keys().next().value);
  earlyPrivateFiles.set(id, entry);
  setTimeout(() => {
    if (earlyPrivateFiles.get(id) === entry) earlyPrivateFiles.delete(id);
  }, config.sealRequestTimeoutMs).unref();
}

// A 171 event may carry the file name only in its text fields. Ordinary
// messages mentioning a file are not evidence that it was uploaded.
function registrationFiles(raw) {
  const files = extractAttachedFiles(raw);
  if (Number(raw.msgType || raw.msg_type) !== 171 || files.some(file => file.name !== "未命名文件")) return files;
  for (const value of [raw.context, raw.content, raw.text, raw.notify]) {
    if (typeof value !== "string") continue;
    const name = value.replace(/<\/?HLT>/g, "").replace(/^\s*\[文件\]\s*/, "").trim();
    if (/^[^\\/:*?"<>|\r\n]{1,245}\.[a-z\d]{1,10}$/i.test(name)) {
      return [{ name, fileId: files[0]?.fileId || raw.fileId || "" }];
    }
  }
  return files;
}

// Only an unclaimed file can be the immediate predecessor. A group has one
// timeline across all participants, while each DM has its own timeline.
const previousFiles = new Map();

function conversationKey(message) {
  return message.isPrivate ? `dm:${message.sender}` : `group:${message.sessionId}`;
}

function directFiles(message) {
  const raw = message.raw || message;
  const files = registrationFiles({ ...raw, quoteInfo: null, quoteInfos: [] });
  return files.filter(file => file.name && file.name !== "未命名文件").map((file, index) => ({
    ...file, messageId: message.id, sender: message.sender, timetag: message.timetag, index,
  }));
}

export function takePreviousFiles(message) {
  const key = conversationKey(message);
  const previous = previousFiles.get(key);
  previousFiles.delete(key);
  if (!previous || !message.sender || previous.sender !== message.sender ||
      (message.timetag && previous.timetag > message.timetag)) return [];
  return previous.files;
}

function rememberPreviousFile(message) {
  const files = directFiles(message);
  if (!files.length || !message.sender) return;
  if (previousFiles.size >= 500) previousFiles.delete(previousFiles.keys().next().value);
  previousFiles.set(conversationKey(message), { sender: message.sender, timetag: message.timetag, files });
}

function unusedPreviousFiles(request, files) {
  if (!files.length) return [];
  const previous = files[0];
  const used = readState().sealRequests.some(other => other.id !== request.id &&
    Boolean(other.isPrivate) === request.isPrivate && other.groupId === request.groupId &&
    other.sender === request.sender && other.files?.some(file => file.messageId === previous.messageId ||
      (previous.timetag && file.timetag === previous.timetag && file.name === previous.name)));
  return used ? [] : files;
}

export function createSealRequest(anchor, command = registrationCommand(anchor) ?? "", previous = []) {
  const existing = getSealRequest(anchor.id);
  if (existing) return existing;
  const deadlineAt = Date.now() + config.sealRequestTimeoutMs;
  const request = {
    id: anchor.id,
    isPrivate: Boolean(anchor.isPrivate),
    groupId: anchor.isPrivate ? null : anchor.sessionId || config.groupTid,
    sender: anchor.sender || "",
    senderName: anchor.senderName || "",
    commandText: command,
    triggerText: anchor.text || command,
    triggerTime: anchor.timetag || Date.now(),
    createdAt: new Date().toISOString(),
    deadlineAt,
    status: "waiting_files",
    files: registrationFiles(anchor.raw || anchor).map((file, index) => ({
      ...file,
      messageId: anchor.id,
      sender: anchor.sender || "",
      timetag: anchor.timetag || Date.now(),
      index,
    })),
    notices: {},
  };
  if (anchor.isPrivate && anchor.timetag) {
    for (const item of earlyPrivateFiles.values()) {
      if (item.sender !== request.sender || item.timetag <= request.triggerTime ||
          item.timetag > request.triggerTime + config.sealRequestTimeoutMs) continue;
      for (const file of item.files) {
        if (file.fileId && request.files.some(existing => existing.fileId === file.fileId)) continue;
        request.files.push({ ...file, sender: item.sender, timetag: item.timetag,
          messageId: item.id, index: request.files.length });
      }
      earlyPrivateFiles.delete(item.id);
    }
  }
  if (!request.files.length) {
    const fallback = unusedPreviousFiles(request, previous);
    if (fallback.length) {
      request.previousFiles = fallback;
      earlyPrivateFiles.delete(fallback[0].messageId);
    }
  }
  upsertSealRequest(request);
  return request;
}

function sameConversation(request, message) {
  if (request.isPrivate || message.isPrivate) {
    return request.isPrivate && message.isPrivate && request.sender && request.sender === message.sender;
  }
  return String(request.groupId || config.groupTid) === String(message.sessionId || config.groupTid);
}

export function attachFileToSealRequest(message) {
  if (!isFileLike(message.raw || message)) return null;
  const candidates = activeSealRequests().filter((request) => (
    sameConversation(request, message) &&
    request.status === "waiting_files" && request.sender && request.sender === message.sender &&
    Number(message.timetag || Date.now()) >= Number(request.triggerTime || request.createdAtMs || Date.parse(request.createdAt) || 0) - 5000 &&
    Number(message.timetag || Date.now()) <= Number(request.deadlineAt || 0) + 5000
  ));
  const request = candidates.sort((a, b) => Number(b.createdAtMs || Date.parse(b.createdAt) || 0) - Number(a.createdAtMs || Date.parse(a.createdAt) || 0))[0];
  if (!request) {
    rememberPreviousFile(message);
    if (message.isPrivate) rememberPrivateFile(message);
    return null;
  }
  const extracted = registrationFiles(message.raw || message);
  if (!extracted.length) return request;
  const existing = new Map((request.files || []).map((file) => [file.fileId || `${file.messageId}:${file.name}`, file]));
  for (const [index, file] of extracted.entries()) {
    const key = file.fileId || `${message.id}:${file.name}`;
    if (!existing.has(key)) existing.set(key, {
      ...file,
      messageId: message.id,
      sender: message.sender || "",
      timetag: message.timetag || Date.now(),
      index,
    });
  }
  return updateSealRequest(request.id, { files: [...existing.values()], previousFiles: [] });
}

export function scheduleSealRequest(request, { onComplete } = {}) {
  const delay = Math.max(0, Number(request.deadlineAt || Date.now()) - Date.now());
  return setTimeout(() => finalizeSealRequest(request.id, { onComplete }).catch((error) => {
    console.error(`[ae-bot] seal table request ${request.id} failed: ${error.stack || error.message}`);
  }), delay);
}

export function restoreSealRequestSchedules({ onComplete, groupId, isPrivate = false } = {}) {
  const timers = [];
  for (const request of activeSealRequests()) {
    if (Boolean(request.isPrivate) !== isPrivate || request.status !== "waiting_files") continue;
    if (groupId && String(request.groupId) !== groupId) continue;
    timers.push(scheduleSealRequest(request, { onComplete }));
  }
  return timers;
}

export function findDuplicateConfirmationRequest(message) {
  return activeSealRequests().find((request) => (
    request.status === "waiting_duplicate_confirmation" &&
    sameConversation(request, message) &&
    (!request.sender || !message.sender || request.sender === message.sender)
  )) || null;
}
export async function confirmSealRequestNotDuplicate(requestId, onComplete) {
  const request = getSealRequest(requestId);
  if (!request || request.status !== "waiting_duplicate_confirmation") return false;
  const updated = updateSealRequest(requestId, { duplicateDecision: "否", status: "waiting_files" });
  return finalizeSealRequest(updated.id, { force: true, onComplete });
}

export async function finalizeSealRequest(requestId, { force = false, onComplete } = {}) {
  const request = getSealRequest(requestId);
  if (!request || request.status === "recorded" || request.status === "disabled") return request;
  if (!force && Date.now() < Number(request.deadlineAt || 0)) return request;
  if (!claimSealRequestRecord(requestId)) return getSealRequest(requestId);
  try {
    await recoverMissingFiles(getSealRequest(requestId));
    let current = getSealRequest(requestId);
    if (!current.files.length && current.previousFiles?.length) {
      current = updateSealRequest(requestId, { files: current.previousFiles, previousFiles: [] });
    }
    const rows = await buildSealRows(current);
    const duplicates = duplicateRows(rows);
    if (duplicates.length && current.duplicateDecision !== "否") {
      updateSealRequest(requestId, { status: "waiting_duplicate_confirmation", duplicateCandidates: duplicates });
      if (onComplete) await onComplete({ type: "duplicate", request: current, rows, duplicates });
      return getSealRequest(requestId);
    }
    const result = config.sealTable.enabled
      ? await createSealRecords(rows)
      : { dryRun: true, disabled: true, success: 0, records: [], rows };
    const recordIds = (result.records || []).map((record) => record.recordId || record.id).filter(Boolean);
    const finalRequest = updateSealRequest(requestId, {
      status: config.sealTable.enabled ? "recorded" : "disabled",
      recordedAt: new Date().toISOString(),
      recordIds,
      rows,
      result: {
        dryRun: Boolean(result.dryRun),
        disabled: Boolean(result.disabled),
        success: Number(result.success || rows.length),
      },
    });
    if (onComplete) await onComplete({ type: "recorded", request: finalRequest, rows, result });
    return finalRequest;
  } finally {
    releaseSealRequestRecord(requestId);
  }
}

// Some SDKs only deliver @ events. Only query the configured registration
// group. Check the prior message only when the attachment window is empty.
async function recoverMissingFiles(request) {
  // Fabric searches the operator's own conversations, not the bot's DMs.
  if (request.isPrivate || process.env.SEAL_FILE_LOOKUP !== "true" || request.files.length || !request.sender ||
      !config.sealGroupTids.includes(String(request.groupId)) || !request.triggerTime) return;
  const start = Number(request.triggerTime);
  const end = start + config.sealRequestTimeoutMs;
  if (!Number.isSafeInteger(start) || start < 1e12 || !Number.isSafeInteger(end)) return;
  try {
    const response = await invokePopoTool("popo_message_search", [
      "type=1", "page=0", "pageSize=100", "msgType=0",
      `sessionList=${JSON.stringify([String(request.groupId)])}`,
      `timeStart=${start - 1}`, `timeEnd=${end + 1}`,
    ], 10000);
    const result = unwrapFabric(response);
    if (!Array.isArray(result?.result_list) || result.has_more === true || Number(result.has_more) === 1) {
      console.warn(`[ae-bot] incomplete file lookup for ${request.id}`);
      return;
    }
    let files = collectRecoveredFiles(request, result.result_list, end);
    if (!files.length && !request.previousFiles?.length && !getSealRequest(request.id).files.length) {
      // Search separately so a busy preceding interval cannot truncate the
      // original post-command search. Keep other senders in the timeline.
      const earlier = await invokePopoTool("popo_message_search", [
        "type=1", "page=0", "pageSize=100", "msgType=0",
        `sessionList=${JSON.stringify([String(request.groupId)])}`,
        `timeStart=${start - config.sealRequestTimeoutMs - 1}`, `timeEnd=${start + 1}`,
      ], 10000);
      const history = unwrapFabric(earlier);
      if (Array.isArray(history?.result_list) && !Number(history.has_more)) {
        files = unusedPreviousFiles(request, previousGroupFiles(request, history.result_list));
      }
    }
    if (files.length && !getSealRequest(request.id).files.length) {
      updateSealRequest(request.id, { files, previousFiles: [] });
      console.info(`[ae-bot] recovered ${files.length} file(s) for ${request.id}`);
    }
  } catch {
    console.warn(`[ae-bot] file lookup failed for ${request.id}`);
  }
}

export function previousGroupFiles(request, rows) {
  const previous = rows.map(normalizeMessage)
    .filter(item => String(item.sessionId) === String(request.groupId) && item.id !== request.id &&
      item.timetag >= request.triggerTime - config.sealRequestTimeoutMs && item.timetag < request.triggerTime)
    .sort((a, b) => b.timetag - a.timetag);
  const item = previous[0];
  if (!item?.id || item.sender !== request.sender || item.timetag === previous[1]?.timetag) return [];
  if (isSealMention(item.raw)) return [];
  return directFiles(item);
}

export function collectRecoveredFiles(request, rows, end) {
  const messages = rows.map(normalizeMessage).filter(item => item.id && item.sender === request.sender &&
    String(item.sessionId) === String(request.groupId) && item.timetag >= request.triggerTime && item.timetag <= end)
    .sort((a, b) => a.timetag - b.timetag);
  const files = new Map();
  for (const item of messages) {
    if (item.timetag > request.triggerTime && isSealMention(item.raw)) break;
    if (Number(item.raw.msg_type || item.raw.msgType) !== 171) continue;
    for (const file of registrationFiles(item.raw)) {
      const key = file.fileId || `${item.id}:${file.name}`;
      if (!files.has(key)) files.set(key, { ...file, sender: item.sender, messageId: item.id, timetag: item.timetag, index: files.size });
    }
  }
  return [...files.values()];
}

async function buildSealRows(request) {
  const command = parseRequestText(request.commandText);
  const files = request.files || [];
  const salesOptions = await resolveSalesOptions();
  const sales = await resolveSales(request, command, salesOptions);
  const sources = files.length > 1 ? files : files.length === 1 ? files : [null];
  return sources.map((file) => {
    const fromFile = file ? parseFileName(file.name) : null;
    const preferCommand = files.length <= 1 && (command.reliable || command.fields);
    const parsed = preferCommand ? command : (fromFile || command);
    const customer = parsed.customer || command.customer || fromFile?.customer || "未识别客户";
    const fileType = parsed.fileType || command.fileType || fromFile?.fileType || "未识别文件类型";
    const overview = files.length > 1 && file?.name
      ? file.name
      : `${customer}-${fileType}`;
    return {
      overview,
      customer,
      fileType,
      sales,
      originalFileName: file?.name || "",
      sourceMessageId: file?.messageId || "",
    };
  });
}

async function resolveSalesOptions() {
  const configured = String(process.env.SEAL_TABLE_SALES_OPTIONS || "")
    .split(/[|,，、]/).map((value) => value.trim()).filter(Boolean);
  if (config.sealTable.dryRun && configured.length) return configured;
  try {
    const options = await getSalesOptions();
    return options.length ? options : configured;
  } catch (error) {
    if (configured.length) return configured;
    console.warn(`[ae-bot] unable to read sales options from seal table: ${error.message}`);
    return [];
  }
}

async function resolveSales(request, command, salesOptions) {
  const fromCommand = command.fields
    ? salesOptions.find(name => name === command.fields.sales)
    : salesOptions.slice().sort((a, b) => b.length - a.length).find(name => command.raw.includes(name));
  if (fromCommand) return fromCommand;
  let senderName = request.senderName;
  if (!senderName && request.sender) senderName = await lookupSenderName(request.sender);
  if (!senderName) return "";
  return salesOptions.find((name) => name === senderName) || "";
}

async function lookupSenderName(uid) {
  if (senderNameCache.has(uid)) return senderNameCache.get(uid);
  try {
    const response = await invokePopoTool("popo_userinfo_search", [
      `query=${uid}`,
      "type=1",
      "page=0",
      "pageSize=10",
      "searchRange=1",
      "includeRobot=false",
    ]);
    const data = unwrapFabric(response);
    const rows = data?.result_list || data?.users || data?.content || [];
    const first = Array.isArray(rows) ? rows[0] : null;
    const name = first?.content?.name || first?.name || first?.userName || "";
    senderNameCache.set(uid, name);
    return name;
  } catch {
    return "";
  }
}

// Parse labelled lines before the free-text heuristic. A missing field can
// then fall back to the attachment without consuming another line's label.
function readSealFields(text) {
  const fields = {};
  const labels = /(?:^|[\s,，;；])(销售|客户名称|客户|文件类型)[ \t]*[:：]/gu;
  const matches = [...text.matchAll(labels)];
  if (!matches.length) return null;
  for (const [i, match] of matches.entries()) {
    const label = match[1];
    const value = text.slice(match.index + match[0].length, matches[i + 1]?.index)
      .split(/\n|\[文件\]/u, 1)[0].trim();
    if (label === "销售") fields.sales = value.replace(/^[@＠]\s*/, "");
    else if (label === "文件类型") fields.fileType = value;
    else fields.customer = value;
  }
  return fields;
}

export function parseRequestText(input) {
  const raw = sealPlainText(input);
  const fields = readSealFields(raw);
  if (fields) {
    const { customer = "", fileType = "" } = fields;
    return { raw, customer, fileType, fields, reliable: Boolean(customer && fileType) };
  }
  const normalized = raw.replace(/\s+/g, " ");
  const withoutUrgent = normalized.replace(/加急/g, "");
  const unknownSalesCandidate = withoutUrgent.match(/(?:给|为)\s*([^\s的]+(?:\s+[^\s的]+)?)\s*的/)?.[1] || "";
  const suffix = /盖章\s+([^\r\n]+\.(?:docx?|xlsx?|pdf|pptx?))$/i.exec(withoutUrgent);
  const cleaned = (suffix ? withoutUrgent.slice(0, suffix.index) : withoutUrgent)
    .replace(/^(请|麻烦|帮我|帮忙|需要|给我|为我)+/g, "")
    .replace(/^(给|为)\s*[^的]+的/, "")
    .replace(/^(帮我|请)\s*/g, "")
    .replace(/盖章/g, " ")
    .replace(/[：:，,、。.!！]+/g, " ")
    .trim();
  // A file name in a text message can supply a customer hint, but does not
  // certify an upload. Keep an explicit customer in the command first.
  let parsed = parseBusinessPhrase(cleaned);
  if (suffix && !parsed.customer) {
    const file = parseFileName(suffix[1]);
    if (file.reliable) parsed = { customer: file.customer, fileType: parsed.fileType || file.fileType };
  }
  return {
    raw: normalized,
    ...parsed,
    reliable: Boolean(parsed.customer && parsed.fileType),
    unknownSalesCandidate: unknownSalesCandidate && !normalized.includes(`${unknownSalesCandidate}的`) ? "" : unknownSalesCandidate,
  };
}

export function parseFileName(fileName) {
  const original = String(fileName || "").replace(/<\/?HLT>/g, "").trim();
  const withoutExtension = original.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  const cleaned = withoutExtension.replace(/^盖章\s*/i, "").trim();
  const parsed = parseBusinessPhrase(cleaned);
  return { original, ...parsed, reliable: Boolean(parsed.customer && parsed.fileType) };
}

function parseBusinessPhrase(input) {
  const text = String(input || "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  const typeOnly = documentTypeTerms.find(term => term.toLowerCase() === text.toLowerCase());
  if (typeOnly) return { customer: "", fileType: text };
  const escapedTerms = documentTypeTerms.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const match = new RegExp(`(.+?)[\\s_-]*(${escapedTerms})(?=$|[\\s_.-])`, "i").exec(text);
  if (match) {
    const customer = cleanCustomer(match[1]);
    const fileType = match[2].trim();
    return { customer, fileType };
  }
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return { customer: cleanCustomer(parts.slice(0, -1).join(" ")), fileType: parts.at(-1) };
  }
  return { customer: cleanCustomer(text), fileType: "" };
}

function cleanCustomer(value) {
  return String(value || "")
    .replace(/^(请|麻烦|帮我|帮忙|给|为|客户|的)+/g, "")
    .replace(/[\\/_-]+$/g, "")
    .trim();
}

function duplicateRows(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = `${row.customer.toLowerCase()}|${(row.originalFileName || row.overview).toLowerCase()}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return rows.filter((row) => {
    const key = `${row.customer.toLowerCase()}|${(row.originalFileName || row.overview).toLowerCase()}`;
    return counts.get(key) > 1;
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function formatSealRequestFeedback({ rows, dryRun = false, disabled = false }) {
  const prefix = dryRun ? "测试模式：已生成盖章需求登记预览（未写入多维表）" : disabled ? "盖章需求登记功能未启用" : "该盖章需求已记录";
  const lines = [prefix];
  if (rows.length > 1) lines.push(`记录数量：${rows.length}`);
  const customers = [...new Set(rows.map((row) => row.customer).filter(Boolean))];
  const fileTypes = [...new Set(rows.map((row) => row.fileType).filter(Boolean))];
  const sales = [...new Set(rows.map((row) => row.sales).filter(Boolean))];
  lines.push(`客户：${customers.join("、") || "未识别客户"}`);
  lines.push(`文件类型：${fileTypes.join("、") || "未识别文件类型"}`);
  lines.push(`销售：${sales.join("、") || "未识别销售名称"}`);
  return lines.join("\n");
}

export function formatDuplicateFeedback() {
  return "请判断是否重复提交";
}

export function isDuplicateNegativeReply(message) {
  const command = commandTextAfterMention(message.raw || message);
  const rawText = message.text || message.raw?.text || message.raw?.content || message.raw?.notify || message.raw?.context || "";
  const candidate = command === null ? String(rawText).trim() : command.trim();
  return /^(不是|没有|否)\s*[。.!！]?$/u.test(candidate);
}

export function formatMissingFileFeedback() {
  return "请上传盖章文件";
}







