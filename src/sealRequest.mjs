import { setTimeout as delay } from "node:timers/promises";
import { config } from "./config.mjs";
import { sealPlainText, registrationAttachments, registrationCommand } from "./messages.mjs";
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

export function parseRequestText(input) {
  const raw = sealPlainText(input).split("[文件]", 1)[0].trim();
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
  if (!fields.customer || !fields.fileType) {
    return { error: "请填写“客户：客户名称”和“文件类型：单据类型”，无客户请写“客户：无”，并在同一条消息中附上一个盖章文件。" };
  }
  return {
    raw,
    customer: fields.customer === "无" ? "" : fields.customer,
    fileType: fields.fileType,
    sales: fields.sales?.replace(/^[@＠]\s*/, "") || "",
  };
}

// POPO indexes the embedded file after the message body. The context API
// returns the body alone. Only compare representations of the same UUID.
export async function lookupInlineFile(anchor, invoke = invokePopoTool) {
  const { sessionId, sender, id, timetag } = anchor;
  const group = String(sessionId || "");
  if (anchor.isPrivate || !config.sealGroupTids.includes(group) || group === String(config.groupTid) ||
      !id || !sender || !Number.isSafeInteger(timetag) || timetag < 1e12) return null;

  const params = ["query=盖章小能手", "type=1", "page=0", "pageSize=20", "msgType=0",
    `sessionList=${JSON.stringify([group])}`, `timeStart=${timetag - 5000}`, `timeEnd=${timetag + 5000}`];
  let hit;
  for (const wait of [0, 1500, 3500]) {
    if (wait) await delay(wait);
    const search = unwrapFabric(await invoke("popo_message_search", params, 10000));
    if (!Array.isArray(search?.result_list)) throw new Error("search unavailable");
    hit = search.result_list.find(row => String(row.session_id) === group &&
      row.msg_id === id && row.nfrom === sender && Math.abs(Number(row.t_msg) - timetag) <= 5000);
    if (hit) break;
  }
  if (!hit) throw new Error("message not indexed");
  const sessionMsg = [{ sessionId: group, sessionType: hit.sessionType, uuids: [id], msgTime: [hit.t_msg] }];
  const detail = unwrapFabric(await invoke("popo_message_context", [`sessionMsg=${JSON.stringify(sessionMsg)}`], 10000));
  const session = detail?.msgContext?.find(item => String(item.sessionId) === group);
  const original = session?.contextInfo?.flat().find(row => row.uuid === id && row.nfrom === sender);
  const body = sealPlainText(original?.context);
  const indexed = sealPlainText(hit.content);
  if (!body || !indexed) throw new Error("message body unavailable");
  if (indexed === body) return null;
  const suffix = indexed.slice(body.length);
  if (!indexed.startsWith(body) || !/^\s/u.test(suffix)) throw new Error("message body mismatch");
  const name = suffix.trim();
  if (!/^[^\\/:*?"<>|\r\n]{1,245}\.[a-z0-9]{1,10}$/i.test(name) || /\.[a-z0-9]{1,10}\s/i.test(name)) {
    throw new Error("ambiguous file suffix");
  }
  const command = registrationCommand({raw: {text: body}});
  if (command === null || parseRequestText(command).error) throw new Error("incomplete message body");
  return { command, file: { name, fileId: "", source: "indexed-message" } };
}

export function createSealRequest(anchor, command = registrationCommand(anchor), files = registrationAttachments(anchor.raw || anchor)) {
  if (command === null) return null;
  const existing = getSealRequest(anchor.id);
  if (existing) return existing;
  if (files.length > 1) {
    const prefix = anchor.isPrivate ? "以“盖章小能手”开头" : "@盖章小能手";
    return { error: `每条消息只能附一个盖章文件。请分条发送，每条都${prefix}，填写客户和文件类型，并附上对应文件。` };
  }
  // Some POPO representations render the file card as a separate line.
  const name = files[0]?.name;
  const text = name && command.endsWith(name) && /\s$/u.test(command.slice(0, -name.length))
    ? command.slice(0, -name.length).trimEnd()
    : command.split("\n").filter(line => line.trim() !== name).join("\n");
  const form = parseRequestText(text);
  if (form.error) return form;
  if (!files.length) return { missingFile: true, error: "机器人未识别到本条消息的附件。请把一个文件附在需求消息中。若已附上，请联系李卓军核对。" };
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
    files: [{ ...files[0], messageId: anchor.id }],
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
    const [file] = request.files;
    if (!command?.fileType || typeof command.customer !== "string" || request.files.length !== 1 || file.messageId !== requestId) {
      throw new Error("盖章需求字段或附件不完整");
    }
    const { customer, fileType } = command;
    const sales = await resolveSales(request, command, await resolveSalesOptions());
    const rows = [{
      overview: customer ? `${customer}-${fileType}` : fileType,
      customer, fileType, sales,
      originalFileName: file.name,
      sourceMessageId: file.messageId,
    }];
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
  return [prefix, `客户：${row.customer}`, `文件类型：${row.fileType}`, `销售：${row.sales || "未识别销售名称"}`].join("\n");
}
