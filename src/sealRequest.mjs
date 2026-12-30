import { setTimeout as delay } from "node:timers/promises";
import { config } from "./config.mjs";
import { isOaGroup, sealPlainText, registrationAttachments, registrationCommand } from "./messages.mjs";
import { unwrapFabric } from "./json.mjs";
import { invokePopoTool } from "./popoTool.mjs";
import {
  activeSealRequests,
  claimSealRequestRecord,
  getSealRequest,
  releaseSealRequestRecord,
  updateSealRequest,
  upsertSealRequest,
} from "./state.mjs";
import { createSealRecords, getSalesOptions } from "./sealTable.mjs";

const senderNameCache = new Map();

const documentTypes = [
  "报价单", "结算单", "对账单", "对账函", "合同书", "合同", "协议书", "协议", "发票", "收据",
  "授权书", "委托书", "证明", "确认单", "订单", "采购单", "付款单", "收款单",
  "invoice", "quotation", "quote", "statement", "agreement", "contract", "purchase order", "po",
];

function fileHints(name) {
  const stem = name.replace(/\.[a-z0-9]{1,10}$/i, "").replace(/^盖章[\s_-]*/, "").trim();
  const type = documentTypes.find(term => stem.toLowerCase().endsWith(term));
  if (!type) return {};
  const prefix = stem.slice(0, -type.length);
  if (/^[a-z]/i.test(type) && /[a-z]$/i.test(prefix)) return {};
  const customer = prefix.replace(/[\s_-]+$/, "");
  return { customer, fileType: stem.slice(-type.length) };
}

export function parseRequestText(input, filename = "") {
  // Some rich-text views append the file card to the last form field.
  const raw = sealPlainText(input).split("[文件]", 1)[0]
    .replace(/(?:^|\n)[^\n：:]*\.(?:docx?|xlsx?|pptx?|pdf|zip|png|jpe?g)\s*$/iu, "")
    .replace(/[ \t]+[^\s：:]+\.(?:docx?|xlsx?|pptx?|pdf|zip|png|jpe?g)\s*$/iu, "").trim();
  const labels = /(?:^|[\s,，;；])(销售|客户名称|客户|文件类型)[ \t]*[:：]/gu;
  const matches = [...raw.matchAll(labels)];
  const fields = {};
  for (const [index, match] of matches.entries()) {
    const key = match[1] === "销售" ? "sales" : match[1] === "文件类型" ? "fileType" : "customer";
    const value = raw.slice(match.index + match[0].length, matches[index + 1]?.index)
      .split("\n", 1)[0].trim();
    if (key in fields) return { error: "每条消息请只填写一组销售、客户和文件类型，多份文件请分条发送。" };
    fields[key] = value;
  }
  if (filename && (!fields.customer || !fields.fileType)) {
    const hints = fileHints(filename);
    fields.customer ||= hints.customer;
    fields.fileType ||= hints.fileType;
  }
  const missing = [];
  if (!fields.customer) missing.push("客户（无客户请填“无”）");
  if (!fields.fileType) missing.push("文件类型");
  if (missing.length) return { missingFields: true, error: "请填写" + missing.join("和") + "。" };
  return {
    raw,
    customer: fields.customer === "无" ? "" : fields.customer,
    fileType: fields.fileType,
    sales: fields.sales?.replace(/^[@＠]\s*/, "") || "",
  };
}

// POPO indexes the embedded file after the message body. The context API
// returns the body alone. Only compare representations of the same UUID.
export async function lookupInlineFile(anchor, invoke = invokePopoTool, sleep = delay) {
  const { sessionId, sender, id, timetag } = anchor;
  const group = String(sessionId || "");
  if (anchor.isPrivate || !group ||
      !id || !sender || !Number.isSafeInteger(timetag) || timetag < 1e12) return null;

  const params = ["query=盖章小能手", "type=1", "page=0", "pageSize=20", "msgType=0",
    `sessionList=${JSON.stringify([group])}`, `timeStart=${timetag - 5000}`, `timeEnd=${timetag + 5000}`];
  // POPO may index the body first and add the filename later. Retry reads only.
  const deadline = Date.now() + 45000;
  const query = async (tool, args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("lookup deadline");
    return unwrapFabric(await invoke(tool, args, Math.min(remaining, 12000)));
  };
  let reason = "message not indexed";
  for (const wait of [0, 1500, 3500, 7000, 12000]) {
    if (Date.now() + wait >= deadline) break;
    if (wait) await sleep(wait);
    let search;
    try {
      search = await query("popo_message_search", params);
    } catch {
      reason = "search failed";
      continue;
    }
    if (!Array.isArray(search?.result_list)) {
      reason = "search unavailable";
      continue;
    }
    const hit = search.result_list.find(row => String(row.session_id) === group &&
      row.msg_id === id && row.nfrom === sender && Math.abs(Number(row.t_msg) - timetag) <= 5000);
    if (!hit) {
      reason = "message not indexed";
      continue;
    }
    const indexed = sealPlainText(hit.content);
    if (!/\.[a-z0-9]{1,10}$/i.test(indexed)) {
      reason = "filename not indexed";
      continue;
    }
    const sessionMsg = [{ sessionId: group, sessionType: hit.sessionType, uuids: [id], msgTime: [hit.t_msg] }];
    let detail;
    try {
      detail = await query("popo_message_context", [`sessionMsg=${JSON.stringify(sessionMsg)}`]);
    } catch {
      reason = "context failed";
      continue;
    }
    const session = detail?.msgContext?.find(item => String(item.sessionId) === group);
    const original = session?.contextInfo?.flat().find(row => row.uuid === id && row.nfrom === sender);
    const body = sealPlainText(original?.context);
    if (!body || indexed === body) {
      reason = body ? "no distinct filename" : "message body unavailable";
      continue;
    }
    return indexedAttachment(body, indexed);
  }
  throw new Error(reason);
}

function indexedAttachment(body, indexed) {
  const suffix = indexed.slice(body.length);
  if (!indexed.startsWith(body) || !/^\s/u.test(suffix)) throw new Error("message body mismatch");
  const name = suffix.trim();
  if (!/^[^\\/:*?"<>|\r\n]{1,245}\.[a-z0-9]{1,10}$/i.test(name) || /\.[a-z0-9]{1,10}\s/i.test(name)) {
    throw new Error("ambiguous file suffix");
  }
  const command = registrationCommand({raw: {text: body}});
  if (command === null) throw new Error("missing registration command");
  return { command, file: { name, fileId: "", source: "indexed-message" } };
}

const aeDefaults = { sales: "赵琪", project: "网易游戏" };

export function hasValidRegistrationSource(request) {
  if (request.registrationSource === "ae-file") {
    return !request.isPrivate && String(request.groupId) === String(config.groupTid) &&
      Boolean(request.form?.sales && request.form.project) &&
      request.files?.length === 1 && request.files[0]?.messageId === request.id &&
      Boolean(request.files[0].name?.trim()) && request.files[0].name !== "未命名文件";
  }
  if (request.registrationSource === "text") return request.files?.length === 0;
  // Older registrations always stored the single attachment with its source UUID.
  return request.files?.length === 1 && request.files[0]?.messageId === request.id;
}

export function createSealRequest(anchor, command = registrationCommand(anchor), suppliedFiles) {
  if (command === null) return null;
  const existing = getSealRequest(anchor.id);
  if (existing) return existing;
  const aeGroup = !anchor.isPrivate && isOaGroup(anchor);
  let form = aeGroup ? { raw: command, ...aeDefaults } : parseRequestText(command);
  let files = [];
  if (aeGroup || form.missingFields) {
    const candidates = suppliedFiles ?? registrationAttachments(anchor.raw || anchor);
    if (candidates.length > 1) return { error: (form.error || "") + "多份文件请分条发送。" };
    const file = candidates[0];
    if (!file?.name?.trim() || file.name === "未命名文件") {
      if (aeGroup) return { needsFileLookup: true, error: "未识别到盖章文件，请在同一条盖章消息中附上文件。" };
      return { ...form, needsFileLookup: true };
    }
    if (!aeGroup) form = parseRequestText(command, file.name);
    files = [{ ...file, messageId: anchor.id }];
  }
  if (form.error) return form;
  return upsertSealRequest({
    id: anchor.id,
    isPrivate: Boolean(anchor.isPrivate),
    groupId: anchor.isPrivate ? null : anchor.sessionId,
    sender: anchor.sender || "",
    senderName: anchor.senderName || "",
    form,
    sourceTime: anchor.timetag || 0,
    createdAt: new Date().toISOString(),
    status: "ready",
    registrationSource: aeGroup ? "ae-file" : files.length ? "filename" : "text",
    files,
    notices: {},
  });
}

export function scheduleSealRequest(request, { onComplete } = {}) {
  return setTimeout(() => finalizeSealRequest(request.id, { onComplete }).catch((error) => {
    console.error(`[ae-bot] seal table request ${request.id} failed: ${error.stack || error.message}`);
  }), 0);
}

export function restoreSealRequestSchedules({ onComplete, groupId, isPrivate = false } = {}) {
  for (const request of activeSealRequests()) {
    if (Boolean(request.isPrivate) !== isPrivate || (groupId && String(request.groupId) !== groupId)) continue;
    if (request.status === "ready") scheduleSealRequest(request, { onComplete });
    else console.warn(`[ae-bot] 未完成登记，请人工核对 ${request.id} (${request.status})`);
  }
}

export async function finalizeSealRequest(requestId, { onComplete } = {}) {
  const request = getSealRequest(requestId);
  if (request?.status !== "ready" || !claimSealRequestRecord(requestId)) return request;
  try {
    const command = request.form;
    const aeFile = request.registrationSource === "ae-file";
    if (!hasValidRegistrationSource(request) || (!aeFile && (!command?.fileType || typeof command.customer !== "string"))) {
      throw new Error("盖章需求字段或消息来源不完整");
    }
    const originalFileName = request.files[0]?.name || "";
    const row = { originalFileName, sourceMessageId: requestId };
    if (aeFile) {
      Object.assign(row, { overview: originalFileName, sales: command.sales, project: command.project });
    } else {
      const { customer, fileType } = command;
      const sales = await resolveSales(request, command, await resolveSalesOptions());
      Object.assign(row, { customer, fileType, sales, overview: customer ? customer + "-" + fileType : fileType });
    }
    const rows = [row];
    // After a crash during a live write, verify the table before retrying.
    const live = config.sealTable.enabled && !config.sealTable.dryRun;
    if (live) updateSealRequest(requestId, { status: "writing", rows });
    const result = config.sealTable.enabled
      ? await createSealRecords(rows)
      : { dryRun: true, disabled: true, success: 0, records: [], rows };
    const recordIds = (result.records || []).map((record) => record.recordId || record.id).filter(Boolean);
    if (live && recordIds.length !== 1 && Number(result.success) !== 1) {
      throw new Error("未确认盖章登记成功，请核对多维表");
    }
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

async function resolveSalesOptions() {
  const configured = String(process.env.SEAL_TABLE_SALES_OPTIONS || "")
    .split(/[|,，、]/).map((value) => value.trim()).filter(Boolean);
  if (config.sealTable.dryRun && configured.length) return configured;
  try {
    return await getSalesOptions();
  } catch (error) {
    console.warn(`[ae-bot] unable to read sales options from seal table: ${error.message}`);
    return [];
  }
}

async function resolveSales(request, command, salesOptions) {
  const fromCommand = salesOptions.find(name => name === command.sales) ||
    salesOptions.slice().sort((a, b) => b.length - a.length).find(name => command.raw.includes(name));
  if (fromCommand) return fromCommand;
  let senderName = request.senderName;
  if (!senderName && request.sender && salesOptions.length) senderName = await lookupSenderName(request.sender);
  return salesOptions.find(name => name === senderName?.trim()) || "";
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
    const first = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    const name = first?.content?.name || first?.name || first?.userName || "";
    senderNameCache.set(uid, name);
    return name;
  } catch {
    return "";
  }
}

export function formatSealRequestFeedback({ rows, dryRun = false, disabled = false }) {
  const prefix = disabled ? "盖章需求登记功能未启用" : dryRun ? "测试模式：已生成盖章需求登记预览（未写入多维表）" : "该盖章需求已记录";
  const [row] = rows;
  if (row.project) {
    return [prefix, "需求概述：" + row.overview, "销售：" + row.sales, "项目：" + row.project].join("\n");
  }
  return [prefix, `客户：${row.customer}`, `文件类型：${row.fileType}`, `销售：${row.sales || "未识别销售名称"}`].join("\n");
}
