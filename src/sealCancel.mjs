import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { unwrapFabric } from "./json.mjs";
import { sealPlainText, registrationCommand, isOaGroup } from "./messages.mjs";
import { invokePopoTool } from "./popoTool.mjs";
import { hasValidRegistrationSource, parseRequestText } from "./sealRequest.mjs";
import { cancelTableRecord, findQuotedRecord } from "./sealTable.mjs";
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
// A type-211 reply can contain the entire original form before the new command.
// Separate that prefix before any form parser sees the message.
function cancellationReply(message) {
  const raw = message.raw;
  for (const value of [raw.text, raw.content, raw.context, raw.notify, raw.msg]) {
    if (typeof value !== "string") continue;
    const text = compact(value).replace(/[\u200b\ufeff]/gu, "");
    const match = text.match(/(@?盖章小(?:能手|助手))[\s:：,，、-]*(?:请\s*)?(?:帮我\s*)?取消盖章[。！!，,\s]*$/u);
    if (!match || (!message.isPrivate && !match[1].startsWith("@"))) continue;
    const prefix = text.slice(0, match.index).trim();
    if (!prefix) return { prefix };
    if (hasQuote(raw) || registrationCommand({ isPrivate: message.isPrivate, raw: { text: prefix } })) {
      return { prefix };
    }
  }
  return null;
}

export function isCancellation(message) {
  return Boolean(cancellationReply(message));
}

function hasQuote(raw) {
  return Number(raw.msgType || raw.msg_type) === 211 || quoteId(raw).length > 0 || quotes(raw).length > 0;
}

function quotes(raw) {
  return [raw.quoteInfo, raw.quoteInfos, raw.quotedMsg, raw.quoted_msg, raw.quote_info, raw.quote_infos]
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
    const { rows, partial } = await groupSearch(group, time - 10000, time + 10000);
    const exact = rows.find(row => row.msg_id === message.id && row.nfrom === message.sender);
    const prefix = cancellationReply(message)?.prefix;
    const replies = !exact && !partial && prefix ? rows.filter(row =>
      row.nfrom === message.sender && Number(row.msg_type) === 211 &&
      Math.abs(Number(row.t_msg) - time) < 1000 && cancellationReply({ raw: row })?.prefix === prefix
    ) : [];
    const reply = exact || (replies.length === 1 ? replies[0] : null);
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

function quoteText(quote) {
  return compact(quote?.content || quote?.context || quote?.text);
}

function localCandidates(message, body, window, sender) {
  const command = registrationCommand({ isPrivate: message.isPrivate, raw: { text: body } });
  if (!command) return [];
  return readState().sealRequests.filter(request => {
    if (!inConversation(request, message) || (sender && request.sender !== sender)) return false;
    const time = quoteWindow(request.sourceTime)?.start ?? Date.parse(request.createdAt);
    if (window && !(time >= window.start && time < window.start + window.span)) return false;
    const original = compact(request.form?.raw);
    return original && matchesIndexedText(compact(command), original, request);
  });
}

// Some group search IDs differ from the SDK UUID. Confirm the original
// message by conversation, time and full body before consulting the table.
async function resolveGroupQuote(message, body, window) {
  const { start, span } = window;
  const { rows, partial } = await groupSearch(String(message.sessionId), start - 1, start + span);
  if (partial) return { error: ambiguous };
  const sources = rows.filter(row => {
    if (row.t_msg < start || row.t_msg >= start + span || Number(row.msg_type) === 211) return false;
    const text = compact(row.content);
    return text === body || text.startsWith(body + " ");
  });
  if (sources.length > 1) return { error: ambiguous };
  const [source] = sources;
  if (!source) {
    const local = localCandidates(message, body, window, message.sender);
    if (local.length === 1) return { id: local[0].id };
    return { error: local.length ? ambiguous : missing };
  }
  const original = getSealRequest(source.msg_id);
  if (original) {
    if (original.sender !== source.nfrom || !matchesIndexedText(compact(source.content), body, original)) {
      return { error: ambiguous };
    }
    return { id: original.id };
  }
  const candidates = localCandidates(message, body, window, source.nfrom);
  if (candidates.length > 1) return { error: ambiguous };
  if (candidates.length) return { id: candidates[0].id };
  const command = registrationCommand({ ...message, raw: { text: body } });
  if (!command || !source.msg_id || !source.nfrom || source.nfrom !== message.sender) return { error: missing };
  let row;
  if (isOaGroup(message)) {
    const name = compact(source.content).slice(body.length).trim();
    if (!/^[^\\/:*?"<>|]{1,245}\.[a-z0-9]{1,10}$/i.test(name) || /\.[a-z0-9]{1,10}\s/i.test(name)) {
      return { error: ambiguous };
    }
    row = { overview: name, originalFileName: name, project: "网易游戏" };
  } else {
    const form = parseRequestText(command);
    if (form.error || !form.sales) return { error: missing };
    row = { ...form, overview: form.customer ? form.customer + "-" + form.fileType : form.fileType };
  }
  const match = await findQuotedRecord(row, Number(source.t_msg));
  if (match.ambiguous) return { error: ambiguous };
  if (!match.recordId || readState().sealRequests.some(r => r.recordIds?.includes(match.recordId))) {
    return { error: missing };
  }
  return { id: source.msg_id, legacy: { row, recordId: match.recordId } };
}

export async function resolveCancellationTarget(message) {
  const raw = message.raw;
  const ids = quoteId(raw);
  if ([raw.quotedMsg, raw.quoted_msg, raw.quoteInfos, raw.quote_infos].some(list => Array.isArray(list) && list.length > 1)) {
    return { error: ambiguous };
  }
  const known = ids.map(id => message.isPrivate ? privateRequestId(message.sender, id) : id).filter(getSealRequest);
  if (known.length > 1) return { error: ambiguous };
  if (known.length) return { id: known[0] };
  let quote = quotes(raw).find(q => quoteText(q) && (q.time || q.timetag || q.msgTime));
  const prefix = cancellationReply(message)?.prefix;
  if (!quote && !message.isPrivate && message.timetag && !quotes(raw).some(quoteText)) {
    quote = await indexedQuote(message);
  }
  quote ||= quotes(raw).find(quoteText);
  const body = quoteText(quote) || (hasQuote(raw) ? prefix : "");
  if (!body) return { error: ids.length ? missing : quoteHint };
  const window = quoteWindow(quote?.time || quote?.timetag || quote?.msgTime);
  if (window && !message.isPrivate) return resolveGroupQuote(message, body, window);
  const candidates = localCandidates(message, body, window, message.sender);
  if (!candidates.length) return { error: missing };
  return candidates.length === 1 ? { id: candidates[0].id } : { error: ambiguous };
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
  const { id, error, legacy } = await resolveCancellationTarget(message);
  if (error) return error;
  if (!claimSealCancellation(id)) return "正在处理这条盖章需求的取消申请。";
  try {
    if (legacy) {
      const outcome = await cancelTableRecord(legacy.recordId, legacy.row, () => {});
      return cancellationReplyText(outcome, legacy.row);
    }
    const request = getSealRequest(id);
    if (!inConversation(request, message)) return missing;
    if (request.status === "cancelled") return "已取消";
    const pending = request.status === "cancelling";
    if (pending && !request.cancelDate) return uncertain;
    if (request.registrationSource === "ae-file" && request.rows?.length > 1) {
      return "该消息包含多份盖章需求，请联系李卓军确认要取消的文件。";
    }
    if ((!pending && request.status !== "recorded") || request.result?.dryRun || request.recordIds?.length !== 1 ||
        !request.recordIds[0] || !hasValidRegistrationSource(request)) return missing;
    const row = request.rows?.[0];
    if (request.rows?.length !== 1 || row?.sourceMessageId !== id) return ambiguous;
    if (request.registrationSource === "ae-file") {
      if (request.files.length !== 1 || !row.project || row.project !== request.form?.project ||
          (row.sales && row.sales !== request.form?.sales) ||
          row.overview !== request.files[0].name || row.originalFileName !== row.overview) return ambiguous;
    } else if (!row.sales || !row.fileType ||
        row.overview !== (row.customer ? row.customer + "-" + row.fileType : row.fileType) ||
        request.form?.customer !== row.customer || request.form?.fileType !== row.fileType) {
      return ambiguous;
    }
    if (!matchesQuotedForm(message, request)) return "引用内容与原登记信息不一致，未取消。";
    const outcome = await cancelTableRecord(request.recordIds[0], row, day => {
      const saved = updateSealRequest(id, { status: "cancelling", cancelMessageId: message.id, cancelDate: day });
      if (!saved) throw new Error("Request lost");
    }, pending ? request.cancelDate : null);
    if (outcome === "cancelled") updateSealRequest(id, { status: "cancelled", cancelledAt: new Date().toISOString() });
    return cancellationReplyText(outcome, row);
  } finally {
    releaseSealCancellation(id);
  }
}

function cancellationReplyText(outcome, row) {
  if (outcome === "cancelled") return "已取消";
  if (outcome === "completed") return "该盖章需求已完结。";
  if (outcome === "preview") return "测试模式：已匹配盖章需求，未更新记录。";
  if (outcome === "missing") return missing;
  if (outcome === "mismatch") return row.project
    ? "文件名、销售或项目与原需求不一致，未取消。"
    : "销售、客户名称或文件类型与原需求不一致，未取消。";
  return uncertain;
}
