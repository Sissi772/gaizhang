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

export function createSealRequest(anchor, command = registrationCommand(anchor)) {
  if (command === null) return null;
  const existing = getSealRequest(anchor.id);
  if (existing) return existing;
  const files = registrationAttachments(anchor.raw || anchor);
  if (files.length > 1) {
    const prefix = anchor.isPrivate ? "以“盖章小能手”开头" : "@盖章小能手";
    return { error: `每条消息只能附一个盖章文件。请分条发送，每条都${prefix}，填写客户和文件类型，并附上对应文件。` };
  }
  // Some POPO representations render the file card as a separate line.
  const text = command.split("\n").filter(line => line.trim() !== files[0]?.name).join("\n");
  const form = parseRequestText(text);
  if (form.error) return form;
  if (!files.length) return { error: "请将一个盖章文件附在这条需求消息中，连同完整信息一起重新发送。" };
  return upsertSealRequest({
    id: anchor.id,
    isPrivate: Boolean(anchor.isPrivate),
    groupId: anchor.isPrivate ? null : anchor.sessionId,
    sender: anchor.sender || "",
    senderName: anchor.senderName || "",
    form,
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
