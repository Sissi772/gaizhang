import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { unwrapFabric } from "./json.mjs";
import { sealPlainText, registrationCommand } from "./messages.mjs";
import { invokePopoTool } from "./popoTool.mjs";
import { hasValidRegistrationSource, parseRequestText } from "./sealRequest.mjs";
import { cancelTableRecord } from "./sealTable.mjs";
import {
  claimSealCancellation, releaseSealCancellation, getSealRequest, readState, updateSealRequest,
} from "./state.mjs";

export function privateRequestId(sender, uuid) {
  const key = JSON.stringify([sender, uuid]);
  return `dm-${createHash("sha256").update(key).digest("hex")}`;
}

const quoteHint = "请引用原来已登记的盖章需求，再发送取消盖章。";
const missing = "未找到对应的盖章登记记录，无法取消。";
const ambiguous = "无法唯一确认引用的盖章需求，请联系李卓军核对。";
const uncertain = "暂时无法确认取消结果，请联系李卓军核对。";
const compact = text => sealPlainText(text).replace(/\s+/gu, " ");
const cancelWords = /^(?:请\s*)?(?:帮我\s*)?取消盖章[。！!，,\s]*$/u;

// POPO may concatenate the quoted form and the new reply. Only the final
// wake word and its own command may trigger a cancellation.
export function isCancellation(message) {
  const raw = message.raw;
  const wake = message.isPrivate ? "盖章小能手" : "@盖章小能手";
  return [raw.text, raw.content, raw.context, raw.notify, raw.msg].some(value => {
    if (typeof value !== "string") return false;
    const text = compact(value);
    const pos = text.lastIndexOf(wake);
    if (pos < 0 || (pos > 0 && !/\s/u.test(text[pos - 1]))) return false;
    if (message.isPrivate && pos && !hasQuote(raw)) return false;
    const command = text.slice(pos + wake.length).replace(/^[\s:：,，、-]+/u, "");
    return cancelWords.test(command);
  });
}

function hasQuote(raw) {
  return Number(raw.msgType || raw.msg_type) === 211 || raw.quoteUuid || raw.quoteInfo ||
    raw.quoteInfos?.length || raw.quotedMsg?.length;
}

function quotes(raw) {
  return [raw.quoteInfo, raw.quoteInfos, raw.quotedMsg, raw.quoted_msg]
    .flat().filter(item => item && typeof item === "object");
}

function quoteId(raw) {
  const ids = [raw.quoteUuid, raw.quote_uuid, raw.quoteMsgId];
  for (const item of quotes(raw)) {
    ids.push(item.uuid, item.msgUuid, item.msg_uuid, item.msgId, item.msg_id,
      item.quoteUuid, item.quote_uuid, item.messageId);
  }
  return [...new Set(ids.filter(Boolean).map(String))];
}

function quoteWindow(value) {
  const time = String(value || "").trim();
  if (/^\d{10}(?:\d{3})?$/.test(time)) {
    const ms = time.length === 10 ? 1000 : 1;
    return { start: Number(time) * ms, span: ms };
  }
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?$/.test(time)) return null;
  // POPO's quotedMsg.time is a China-local wall clock, often minute-only.
  const start = Date.parse(time.replace(" ", "T") + "+08:00");
  return Number.isFinite(start) ? { start, span: time.length === 16 ? 60000 : 1000 } : null;
}

async function groupSearch(group, start, end) {
  const result = unwrapFabric(await invokePopoTool("popo_message_search", [
    "query=盖章小能手", "type=1", "page=0", "pageSize=20", "msgType=0",
    `sessionList=${JSON.stringify([group])}`, `timeStart=${start}`, `timeEnd=${end}`,
  ], 10000));
  if (!Array.isArray(result?.result_list)) throw new Error("Search unavailable");
  return { rows: result.result_list.filter(row => String(row.session_id) === group),
    partial: Number(result.has_more) > 0 || result.result_list.length >= 20 };
}

async function indexedQuote(message) {
  const group = String(message.sessionId);
  const stamp = Number(message.timetag);
  const time = stamp > 0 && stamp < 1e10 ? stamp * 1000 : stamp || Date.now();
  for (const wait of [0, 1500, 3500]) {
    if (wait) await delay(wait);
    const { rows } = await groupSearch(group, time - 10000, time + 10000);
    const reply = rows.find(row => row.msg_id === message.id && row.nfrom === message.sender);
    if (!reply) continue;
    if (Number(reply.msg_type) !== 211 || !isCancellation({ raw: reply })) return null;
    return reply.quotedMsg?.length === 1 ? reply.quotedMsg[0] : null;
  }
  return null;
}

function matchesIndexedText(indexed, body, request) {
  if (indexed === body) return true;
  if (!indexed.startsWith(body + " ")) return false;
  const suffix = indexed.slice(body.length + 1);
  if (request.registrationSource === "text") {
    // A complete form skips file inspection. POPO may still index a file card.
    return /^[^\\/:*?"<>|：\r\n]{1,245}\.[a-z0-9]{1,10}$/i.test(suffix);
  }
  return suffix === compact(request.files?.[0]?.name);
}

// A minute-only citation cannot distinguish repeated identical applications.
// Resolve the original UUID from the group history, including failed attempts.
async function resolveTimedQuote(message, quote) {
  const window = quoteWindow(quote.time || quote.timetag || quote.msgTime);
  const body = compact(quote.content || quote.context || quote.text);
  if (!window || !body) return null;
  const { start, span } = window;
  if (message.isPrivate) {
    const command = registrationCommand({ isPrivate: true, raw: { text: body } });
    if (!command) return null;
    const requests = readState().sealRequests.filter(request => {
      if (!request.isPrivate || request.sender !== message.sender) return false;
      const time = quoteWindow(request.sourceTime)?.start ?? Date.parse(request.createdAt);
      if (!(time >= start && time < start + span)) return false;
      const original = compact(request.form?.raw);
      return matchesIndexedText(command, original, request);
    });
    return requests.length === 1 ? requests[0].id : null;
  }
  const { rows, partial } = await groupSearch(String(message.sessionId), start - 1, start + span);
  if (partial) return null;
  const candidates = rows.filter(row => {
    if (row.t_msg < start || row.t_msg >= start + span || Number(row.msg_type) === 211) return false;
    const text = compact(row.content);
    return text === body || text.startsWith(body + " ");
  });
  if (candidates.length !== 1) return null;
  const [source] = candidates;
  const original = getSealRequest(source.msg_id);
  if (original && source.nfrom !== original.sender) return null;
  if (original && !matchesIndexedText(compact(source.content), body, original)) return null;
  return source.msg_id;
}

export async function resolveCancellationTarget(message) {
  const ids = quoteId(message.raw);
  if (ids.length > 1 || message.raw.quotedMsg?.length > 1 || message.raw.quoteInfos?.length > 1) {
    return { error: ambiguous };
  }
  if (ids.length === 1) {
    return { id: message.isPrivate ? privateRequestId(message.sender, ids[0]) : ids[0] };
  }
  let quote = quotes(message.raw).find(item => (item.time || item.timetag || item.msgTime) &&
    (item.content || item.context || item.text));
  if (!quote && !message.isPrivate && (hasQuote(message.raw) || message.timetag)) {
    quote = await indexedQuote(message);
  }
  if (!quote) return { error: quoteHint };
  const id = await resolveTimedQuote(message, quote);
  return id ? { id } : { error: ambiguous };
}

function inConversation(request, message) {
  if (!request || Boolean(request.isPrivate) !== Boolean(message.isPrivate)) return false;
  if (message.isPrivate) return request.sender === message.sender;
  const group = String(message.sessionId || "");
  return Boolean(group) && String(request.groupId) === group;
}

function matchesQuotedForm(message, request) {
  for (const quote of quotes(message.raw)) {
    const text = quote.content || quote.context || quote.text;
    if (typeof text !== "string" || /(?:…|\.\.\.)\s*$/u.test(text)) continue;
    const command = registrationCommand({ isPrivate: message.isPrivate, raw: { text } });
    if (!command) continue;
    const filename = request.files[0]?.name;
    const body = filename && command.endsWith(filename) && /\s$/u.test(command.slice(0, -filename.length))
      ? command.slice(0, -filename.length).trimEnd() : command;
    if (request.registrationSource === "ae-file") {
      if (compact(body) !== compact(request.form.raw)) return false;
      continue;
    }
    const form = parseRequestText(body, filename);
    if (form.error) continue;
    if (form.customer !== request.form.customer || form.fileType !== request.form.fileType ||
        form.sales !== request.form.sales) return false;
  }
  return true;
}

export async function cancelSealRequest(message) {
  if (!isCancellation(message)) return quoteHint;
  const { id, error } = await resolveCancellationTarget(message);
  if (error) return error;
  if (!claimSealCancellation(id)) return "正在处理这条盖章需求的取消申请。";
  try {
    const request = getSealRequest(id);
    if (!inConversation(request, message)) return missing;
    if (request.status === "cancelled") return "已取消";
    if (request.status === "cancelling") return uncertain;
    if (request.registrationSource === "ae-file" && request.rows?.length > 1) {
      return "该消息包含多份盖章需求，请联系李卓军确认要取消的文件。";
    }
    if (request.status !== "recorded" || request.result?.dryRun || request.recordIds?.length !== 1 ||
        !request.recordIds[0] || !hasValidRegistrationSource(request)) return missing;
    const row = request.rows?.[0];
    if (request.rows?.length !== 1 || row?.sourceMessageId !== id) return ambiguous;
    if (request.registrationSource === "ae-file") {
      if (request.files.length !== 1 || !row.project || row.project !== request.form?.project ||
          (row.sales && row.sales !== request.form?.sales) ||
          row.overview !== request.files[0].name || row.originalFileName !== row.overview) return ambiguous;
    } else if (!row.sales || !row.fileType || request.form?.customer !== row.customer || request.form?.fileType !== row.fileType) {
      return ambiguous;
    }
    if (!matchesQuotedForm(message, request)) return "引用内容与原登记信息不一致，未取消。";
    const outcome = await cancelTableRecord(request.recordIds[0], row, () => {
      if (!updateSealRequest(id, { status: "cancelling", cancelMessageId: message.id })) throw new Error("Request lost");
    });
    if (outcome === "preview") return "测试模式：已匹配盖章需求，未删除记录。";
    if (outcome === "missing") return missing;
    if (outcome === "mismatch") return row.project
      ? "文件名、销售或项目与原需求不一致，未取消。"
      : "销售、客户名称或文件类型与原需求不一致，未取消。";
    if (outcome !== "cancelled") return uncertain;
    updateSealRequest(id, { status: "cancelled", cancelledAt: new Date().toISOString() });
    return "已取消";
  } finally {
    releaseSealCancellation(id);
  }
}
