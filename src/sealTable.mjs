import { config } from "./config.mjs";
import { unwrapFabric } from "./json.mjs";
import { invokePopoTool } from "./popoTool.mjs";

let cachedSchema = null;
let cachedAt = 0;

function tableParams() {
  return [
    `locationType=${config.sealTable.locationType}`,
    `documentId=${config.sealTable.documentId}`,
    `datasheetId=${config.sealTable.datasheetId}`,
  ];
}

function fieldName(field) {
  return String(field?.name || field?.fieldName || "").trim();
}

function fieldId(field) {
  return String(field?.id || field?.fieldId || "").trim();
}

function normalizeName(name) {
  return String(name || "").replace(/\s+/g, "").toLowerCase();
}

export async function getSealTableSchema({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedSchema && Date.now() - cachedAt < config.sealTable.fieldCacheMs) return cachedSchema;
  const response = await invokePopoTool("popo_doc_field_list", tableParams());
  const data = unwrapFabric(response);
  const fields = Array.isArray(data?.fields) ? data.fields : Array.isArray(data) ? data : [];
  if (!fields.length) throw new Error("目标多维表未返回字段列表");
  cachedSchema = { fields };
  cachedAt = Date.now();
  return cachedSchema;
}

function findField(fields, expectedName) {
  const expected = normalizeName(expectedName);
  return fields.find((field) => normalizeName(fieldName(field)) === expected && fieldId(field)) || null;
}

export async function getSealTableFields(options) {
  const { fields } = await getSealTableSchema(options);
  const overview = findField(fields, "需求概述");
  const sales = findField(fields, "销售");
  if (!overview) throw new Error("目标多维表缺少“需求概述”字段");
  if (!sales) throw new Error("目标多维表缺少“销售”字段");
  return { overview, sales, fields };
}

export async function getSalesOptions() {
  const { sales } = await getSealTableFields();
  const options = sales?.property?.options || sales?.options;
  if (!Array.isArray(options)) return [];
  return options.map((option) => String(option?.name || option?.id || "").trim()).filter(Boolean);
}

function projectFieldId(fields) {
  const project = findField(fields, "项目");
  if (!project) throw new Error("目标多维表缺少“项目”字段");
  return fieldId(project);
}

function optionIdByName(field, name) {
  const options = field?.property?.options || field?.options || [];
  const hit = options.find((option) => String(option?.name || "").trim() === String(name || "").trim());
  return hit ? String(hit.id || hit.name || name) : String(name || "");
}

export async function createSealRecords(rows) {
  if (!rows.length) return { success: 0, records: [], dryRun: true, rows };
  if (config.sealTable.dryRun) {
    return {
      success: rows.length,
      fail: 0,
      records: [],
      dryRun: true,
      schemaResolved: false,
      rows,
      payloadPreview: rows.map((row) => ({ 需求概述: row.overview, ...(row.sales ? { 销售: row.sales } : {}), ...(row.project ? { 项目: row.project } : {}) })),
    };
  }
  const { overview, sales, fields } = await getSealTableFields();
  const projectId = rows.some(row => row.project) ? projectFieldId(fields) : null;
  const progressField = rows.some(row => row.progress) ? findField(fields, "处理进度") : null;
  const progressId = progressField ? fieldId(progressField) : null;
  const projectField = rows.some(row => row.project) ? findField(fields, "项目") : null;
  const records = rows.map((row) => {
    const overviewId = fieldId(overview);
    const salesId = fieldId(sales);
    if (!overviewId) throw new Error("目标多维表的“需求概述”字段缺少 fieldId");
    const data = { [overviewId]: row.overview };
    if (row.sales && salesId) data[salesId] = optionIdByName(sales, row.sales);
    if (row.project && projectId) data[projectId] = optionIdByName(projectField, row.project);
    if (row.progress && progressId) data[progressId] = optionIdByName(progressField, row.progress);
    return data;
  });
  const response = await invokePopoTool("popo_doc_record_batch_create", [
    ...tableParams(),
    `payload=${JSON.stringify({ records })}`,
  ]);
  const data = unwrapFabric(response) || {};
  const created = Array.isArray(data?.records) ? data.records : [];
  const recordIds = created.map((record) => record.recordId || record.id).filter(Boolean);
  if (projectId && (recordIds.length !== records.length || new Set(recordIds).size !== records.length ||
      Number(data.fail) > 0 || (data.success != null && Number(data.success) !== records.length))) {
    throw new Error("海外AE登记返回的记录数量或 ID 异常，请核对多维表");
  }
  if (recordIds.length) {
    const readbackResponse = await invokePopoTool("popo_doc_record_batch_get", [
      ...tableParams(),
      `payload=${JSON.stringify({ recordIds, selectFields: [fieldId(overview), fieldId(sales), projectId, progressId].filter(Boolean) })}`,
    ]);
    const readbackData = unwrapFabric(readbackResponse);
    const readback = Array.isArray(readbackData) ? readbackData : readbackData?.records || [];
    verifyReadback(readback, records, fieldId(overview), fieldId(sales), projectId, progressId);
  }
  return { ...data, records: created, dryRun: false, rows, fields: { overview, sales } };
}
function verifyReadback(readback, expectedRecords, overviewId, salesId, projectId, progressId) {
  if (readback.length !== expectedRecords.length) {
    throw new Error(`多维表回读记录数量不一致，预期 ${expectedRecords.length}，实际 ${readback.length}`);
  }
  const actual = readback.map((record) => record.data || record);
  for (const expected of expectedRecords) {
    const matched = actual.findIndex((item) => (
      item?.[overviewId] === expected[overviewId] &&
      ((!projectId && !expected[salesId]) ||
        (item?.[salesId]?.name ?? item?.[salesId] ?? "") === (expected[salesId] ?? "")) &&
      (!projectId || !expected[projectId] || (item?.[projectId]?.name ?? item?.[projectId]) === expected[projectId]) &&
      (!progressId || !expected[progressId] || (item?.[progressId]?.name ?? item?.[progressId]) === expected[progressId])
    ));
    if (matched < 0) throw new Error("多维表回读校验失败，字段值与写入值不一致");
    actual.splice(matched, 1);
  }
}

export function resetSealTableSchemaCache() {
  cachedSchema = null;
  cachedAt = 0;
}





// Cancellation is bound to the record ID saved by the original registration.
// Reject business-level errors even if the CLI process itself exited normally.
async function cancellationCall(tool, payload) {
  let data = await invokePopoTool(tool, [...tableParams(), `payload=${JSON.stringify(payload)}`]);
  for (let i = 0; i < 8 && data && typeof data === "object"; i++) {
    if (data.ok === false || (typeof data.status === "number" && data.status !== 1)) {
      throw new Error(`Cancellation API failed: ${tool}`);
    }
    if (!("data" in data)) break;
    data = data.data;
  }
  return data;
}

export async function cancelTableRecord(recordId, row, beforeDelete) {
  const { overview, sales, fields } = await getSealTableFields({ forceRefresh: true });
  const projectId = row.project ? projectFieldId(fields) : null;
  const overviewId = fieldId(overview);
  const salesId = fieldId(sales);
  const recordIds = [recordId];
  async function read() {
    const result = await cancellationCall("popo_doc_record_batch_get", {
      recordIds, selectFields: [overviewId, salesId, projectId].filter(Boolean),
    });
    const records = Array.isArray(result) ? result : result?.records;
    if (!Array.isArray(records)) throw new Error("Invalid cancellation readback");
    return records;
  }
  const records = await read();
  if (records.length !== 1 || (records[0].recordId || records[0].id) !== recordId) return "missing";
  const data = records[0].data || records[0];
  const salesName = data[salesId]?.name ?? data[salesId];
  const expected = row.project ? row.originalFileName : (row.customer ? row.customer + "-" + row.fileType : row.fileType);
  if (projectId && (data[projectId]?.name ?? data[projectId]) !== row.project) return "mismatch";
  if (data[overviewId] !== expected || (salesName || "") !== (row.sales || "")) return "mismatch";
  if (config.dryRun || config.sealTable.dryRun || !config.sealTable.enabled) return "preview";
  beforeDelete();
  const result = await cancellationCall("popo_doc_record_batch_delete", { recordIds });
  if (result?.success !== 1 || result.fail !== 0) throw new Error("Unconfirmed cancellation");
  if ((await read()).length) throw new Error("Record remains after cancellation");
  return "cancelled";
}
