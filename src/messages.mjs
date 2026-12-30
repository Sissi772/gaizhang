import { config } from "./config.mjs";
import { unwrapFabric } from "./json.mjs";
import { recentMessagesFor, recordRecentMessage } from "./state.mjs";
import { invokePopoTool } from "./popoTool.mjs";

function msgId(msg) {
  return msg.uuid || msg.msg_id || msg.msgId || msg.id || msg.messageId;
}

function msgText(msg) {
  return cleanSearchHighlight(String(
    msg.notify ||
    msg.context ||
    msg.content ||
    msg.text ||
    msg.msg ||
    msg.content ||
    msg.fileInfo?.name ||
    msg.quoteInfo?.fileName ||
    ""
  ));
}

function sender(msg) {
  return msg.from || msg.nfrom || msg.fromUid || msg.senderUid || msg.uid || "";
}

function senderName(msg) {
  return msg.fromName || msg.senderName || msg.from_name || msg.nfromName || msg.nickName || msg.nickname || msg.userName || msg.displayName || "";
}

function sessionId(msg) {
  return msg.session_id || msg.sessionId || msg.nto || msg.to || msg.tid || "";
}

function timeTag(msg) {
  const numeric = Number(msg.timetag || msg.t_msg || msg.msgTime || msg.time || 0);
  if (numeric) return numeric;
  const parsed = Date.parse(String(msg.addtime || msg.createTime || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function cleanSearchHighlight(text) {
  return text.replace(/<\/?HLT>/g, "");
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isSealTrigger(msg) {
  const command = commandTextAfterMention(msg);
  return command !== null && command.includes("盖章") && extractSealCodes(msg).length > 0;
}

// Preserve field boundaries in POPO rich text. Keep OA's own command parser separate.
export function sealPlainText(value) {
  return String(value || "")
    .replace(/(?:<|&lt;)br\s*\/?\s*(?:>|&gt;)|<\/(?:p|div)>|\r\n?/gi, "\n")
    .replace(/<\/?(?:p|div|span|a|b|strong|font|HLT)\b[^>]*>/gi, "")
    .replace(/&nbsp;|&#160;|\u00a0/gi, " ")
    .replace(/&amp;/gi, "&")
    .trim();
}

const privateWake = "盖章小能手";
const shortForm = /^盖章(?:小助手)?(?:$|\s*(?:销售|客户(?:名称)?|文件类型)\s*[:：])/u;
const formLabel = /(?:销售|客户(?:名称)?|文件类型)[ \t]*[:：]/u;

function registrationTexts(raw, allowAeCaption = false) {
  const fileEvent = Number(raw.msgType || raw.msg_type) === 171 || raw.msgToken === "[文件]";
  return [raw.text, raw.content, raw.context, raw.notify, raw.msg]
    .filter(value => typeof value === "string")
    .map(sealPlainText)
    .filter(text => {
      if (!text || !fileEvent || formLabel.test(text)) return Boolean(text);
      // File events can carry an explicit AE command alongside the file name.
      return allowAeCaption && afterBotMention(text) !== null &&
        !registrationAttachments(raw).some(file => sealPlainText(file.name) === text);
    });
}

export function needsPrivateWakeHint(message) {
  return message.isPrivate && registrationTexts(message.raw || message).some(text => shortForm.test(text));
}

// POPO can send a short notification and the full form in the same event.
// Select one self-contained command, never splice text across representations.
export function registrationCommand(message) {
  let best = null;
  let bestScore = -1;
  const aeGroup = !message.isPrivate && isOaGroup(message);
  for (const text of registrationTexts(message.raw || message, aeGroup)) {
    let command;
    if (message.isPrivate) {
      if (!text.startsWith(privateWake)) continue;
      command = text.slice(privateWake.length).replace(/^[\s:：,，、-]*/, "").trim();
    } else {
      command = afterBotMention(text);
      if (command === null || (!command.includes("盖章") && !formLabel.test(command))) continue;
    }
    const score = Number(/客户(?:名称)?[ \t]*[:：]/.test(command)) + Number(/文件类型[ \t]*[:：]/.test(command));
    if (score > bestScore || (score === bestScore && command.length > best.length)) {
      best = command;
      bestScore = score;
    }
  }
  return best;
}

export function isPrivateReceiver(uid) {
  return typeof uid === "string" && /^[^\s@,;]+@[^\s@,;]+$/.test(uid) &&
    !/@(?:app|cus)\.robot\.popo\.com$/i.test(uid) && uid !== config.botUid;
}

export function isSealMention(msg) {
  const command = commandTextAfterMention(msg);
  return command !== null && command.includes("盖章");
}

export function isUrgentSealTrigger(msg) {
  const command = commandTextAfterMention(msg);
  return command !== null && command.includes("加急盖章") && extractSealCodes(msg).length > 0;
}

// Inspect each text representation separately, never the filename or quoted message.
export function hasUrgentSealKeywords(raw) {
  const fileEvent = Number(raw.msgType || raw.msg_type) === 171 || raw.msgToken === "[文件]";
  return [raw.text, raw.content, raw.context, raw.notify, raw.msg].some(value => {
    if (typeof value !== "string") return false;
    const text = sealPlainText(value);
    if (fileEvent && /^(?:\[文件\]\s*)?[^\r\n]+\.[a-z\d]{1,10}$/i.test(text)) return false;
    return text.includes("盖章小能手") && text.includes("加急");
  });
}

export function isUrgentSealRequest(msg) {
  if (hasUrgentSealKeywords(msg)) return true;
  const command = commandTextAfterMention(msg);
  return command !== null && command.includes("盖章") && command.includes("加急");
}

export function isConfirmSubmitTrigger(msg) {
  const command = commandTextAfterMention(msg);
  return command !== null && /^(确认提交|提交)$/.test(command.trim());
}

export function extractSealCode(msg) {
  return extractSealCodes(msg)[0] || null;
}

export function extractSealCodes(msg) {
  const command = commandTextAfterMention(msg);
  if (command === null || !command.includes("盖章")) return [];
  // In a combined command the MPC list precedes the registration form.
  // Numbers in customer names and document titles are not OA instructions.
  const header = sealPlainText(command).split(formLabel, 1)[0];
  if (!header.includes("盖章") || command.includes("取消盖章")) return [];
  const rest = header.replace(/加急盖章|盖章/g, " ");
  return [...rest.matchAll(/(?:#|单号|编号|项目)?\s*([A-Za-z]?\d{4,}[A-Za-z0-9-]*)/g)]
    .map((match) => match[1])
    .filter((code) => code !== "111111")
    .filter(Boolean);
}

export function commandTextAfterMention(msg) {
  return afterBotMention(msgText(msg).trim().replace(/[\u3000\s]+/g, " "));
}

function afterBotMention(trimmed) {
  const aliases = [...new Set([config.botName, "盖章小助手", "盖章小能手"].filter(Boolean))];
  for (const alias of aliases) {
    const mention = `@${alias}`;
    const mentionPattern = new RegExp(`(^|[\\s\\u3000])${escapeRegExp(mention)}`);
    const match = trimmed.match(mentionPattern);
    if (!match) continue;
    return trimmed.slice(match.index + match[0].length).replace(/^[\s:：,，、-]*/, "").trim();
  }
  return null;
}
// A file may appear in both the single-file field and an attachment list.
// Keep same-name entries within a list distinct even when the SDK omits IDs.
export function registrationAttachments(raw) {
  const files = [];
  for (const source of [raw.fileInfos, raw.files, raw.attachments, raw.fileInfo]) {
    const entries = (Array.isArray(source) ? source : [source]).map(attachmentInfo).filter(Boolean);
    if (entries.length > 1) return entries;
    if (entries.length === 1) files.push(entries[0]);
  }
  if (!files.length) {
    const direct = attachmentInfo({ fileName: raw.fileName || raw.filename || raw.attachName, fileId: raw.fileId });
    return direct ? [direct] : [];
  }
  const primary = files.find(file => file.fileId) || files[0];
  const distinct = files.find(file => file.fileId && primary.fileId
    ? file.fileId !== primary.fileId
    : file.name !== primary.name);
  return distinct ? [primary, distinct] : [primary];
}

function attachmentInfo(value) {
  if (!value || typeof value !== "object") return null;
  const name = value.name || value.fileName || value.file_name || value.filename || value.title || value.fname || "";
  const fileId = value.fileId || value.fileID || value.file_id || value.fid || value.ufid || "";
  if (!name && !fileId) return null;
  return { name: String(name || "未命名文件").replace(/<\/?HLT>/g, ""), fileId: String(fileId || "") };
}

export function extractAttachedFiles(msg) {
  const raw = msg.raw || msg;
  const values = [raw.fileInfo, raw.fileInfos, raw.quoteInfo, raw.quoteInfos, raw.files, raw.attachments]
    .flatMap((value) => Array.isArray(value) ? value : value ? [value] : []);
  const files = values.map(attachmentInfo).filter(Boolean);
  const directName = raw.fileName || raw.filename || raw.attachName;
  if (!files.length && directName) files.push({ name: String(directName), fileId: String(raw.fileId || "") });
  const unique = new Map();
  for (const file of files) unique.set(file.fileId || file.name, file);
  return [...unique.values()];
}

export function isFileLike(msg) {
  const raw = msg.raw || msg;
  const serialized = JSON.stringify(raw);
  return (
    Number(raw.msg_type) === 171 ||
    Number(raw.msgType) === 171 ||
    raw.msgToken === "[文件]" ||
    extractAttachedFiles(raw).length > 0 ||
    /docs\.popo\.netease\.com|office\.netease\.com/i.test(serialized)
  );
}

export function messageContainsKey(message, key) {
  if (!key) return true;
  return JSON.stringify(message.raw || message).toLowerCase().includes(String(key).toLowerCase());
}

export function messageContainsAnyKey(message, keys) {
  if (!keys?.length) return true;
  return keys.some((key) => messageContainsKey(message, key));
}

export function sortBySealCodeOrder(messages, keys) {
  if (!keys?.length) return messages;
  const byId = new Map();
  const ordered = [];
  for (const key of keys) {
    for (const message of messages) {
      if (byId.has(message.id)) continue;
      if (!messageContainsKey(message, key)) continue;
      byId.set(message.id, message);
      ordered.push(message);
    }
  }
  for (const message of messages) {
    if (!byId.has(message.id)) ordered.push(message);
  }
  return ordered;
}

export async function searchRecentSealTriggers() {
  const messages = await searchPopoMessages("盖章");
  return messages.filter((message) => isSealTrigger(message.raw || message));
}

export async function searchRecentConfirmTriggers() {
  const messages = await searchPopoMessages("提交");
  return messages.filter((message) => isConfirmSubmitTrigger(message.raw || message));
}

export async function searchNearbyFileMessages(anchor) {
  const keys = extractSealCodes(anchor.raw || anchor);
  const fetched = (await Promise.all(keys.map((key) => searchPopoMessages(key)))).flat();
  const candidates = new Map();
  for (const item of [...recentMessagesFor(anchor), ...fetched]) {
    if (isOaGroup(item)) candidates.set(item.id, item);
  }
  // A global MPC search may surface prior-month files with the same code. Keep
  // only files posted immediately around the trigger that requested the seal.
  const found = [...candidates.values()].filter((item) => (
    isFileLike(item.raw || item) &&
    Math.abs(Number(item.timetag || 0) - Number(anchor.timetag || 0)) <= 10 * 60 * 1000
  ));

  const unique = new Map();
  for (const item of found) {
    if (!isFileLike(item.raw)) continue;
    if (!messageContainsAnyKey(item, keys)) continue;
    unique.set(item.id, item);
  }
  const sorted = [...unique.values()].sort((a, b) => {
    const distance = Math.abs(a.timetag - anchor.timetag) - Math.abs(b.timetag - anchor.timetag);
    return distance || a.timetag - b.timetag;
  });
  return sortBySealCodeOrder(sorted, keys);
}

async function searchPopoMessages(query) {
  const payload = await invokePopoTool("popo_message_search", [
    `query=${query}`,
    "type=1",
    "page=0",
    "pageSize=100",
    "msgType=0",
  ]);
  const result = unwrapFabric(payload);
  const unique = new Map();
  for (const row of result?.result_list || []) {
    if (!isOaGroup(row)) continue;
    const message = normalizeMessage(row);
    if (!message.id) continue;
    unique.set(message.id, message);
    recordRecentMessage(message);
  }
  return [...unique.values()];
}

export async function getContext(anchor) {
  return recentMessagesFor(anchor).filter(isOaGroup).map(normalizeMessage);
}

export function normalizeMessage(msg) {
  return {
    id: msgId(msg),
    text: msgText(msg),
    sender: sender(msg),
    senderName: senderName(msg),
    sessionId: sessionId(msg),
    timetag: timeTag(msg),
    raw: msg,
  };
}

export function collectFileBatch(anchor, context) {
  const sorted = [...context].sort((a, b) => a.timetag - b.timetag);
  const maxGapMs = 10 * 60 * 1000;
  const keys = extractSealCodes(anchor.raw || anchor);
  if (keys.length) {
    const matched = sorted.filter((m) => (
      m.id !== anchor.id &&
      Math.abs(anchor.timetag - m.timetag) <= maxGapMs &&
      isFileLike(m.raw) &&
      messageContainsAnyKey(m, keys)
    ));
    return sortBySealCodeOrder(matched, keys);
  }
  return sorted
    .filter((m) => m.id !== anchor.id && Math.abs(anchor.timetag - m.timetag) <= maxGapMs && isFileLike(m.raw))
    .sort((a, b) => {
      const distance = Math.abs(a.timetag - anchor.timetag) - Math.abs(b.timetag - anchor.timetag);
      return distance || a.timetag - b.timetag;
    });
}

export function isOaGroup(message) {
  const group = sessionId(message.raw || message) || message.sessionId;
  return Boolean(group) && String(group) === String(config.groupTid) &&
    (!message.sessionId || String(message.sessionId) === String(group));
}
