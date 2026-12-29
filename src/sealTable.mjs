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
      payloadPreview: rows.map((row) => ({ 需求概述: row.overview, ...(row.sales ? { 销售: row.sales } : {}) })),
    };
  }
  const { overview, sales } = await getSealTableFields();
  const records = rows.map((row) => {
    const overviewId = fieldId(overview);
    const salesId = fieldId(sales);
    if (!overviewId) throw new Error("目标多维表的“需求概述”字段缺少 fieldId");
    const data = { [overviewId]: row.overview };
    if (row.sales && salesId) data[salesId] = row.sales;
    return data;
  });
  const response = await invokePopoTool("popo_doc_record_batch_create", [
    ...tableParams(),
    `payload=${JSON.stringify({ records })}`,
  ]);
  const data = unwrapFabric(response) || {};
  const created = Array.isArray(data?.records) ? data.records : [];
  const recordIds = created.map((record) => record.recordId || record.id).filter(Boolean);
  if (recordIds.length) {
    const readbackResponse = await invokePopoTool("popo_doc_record_batch_get", [
      ...tableParams(),
      `payload=${JSON.stringify({ recordIds, selectFields: [fieldId(overview), fieldId(sales)].filter(Boolean) })}`,
    ]);
    const readbackData = unwrapFabric(readbackResponse);
    const readback = Array.isArray(readbackData) ? readbackData : readbackData?.records || [];
    verifyReadback(readback, records, fieldId(overview), fieldId(sales));
  }
  return { ...data, records: created, dryRun: false, rows, fields: { overview, sales } };
}
function verifyReadback(readback, expectedRecords, overviewId, salesId) {
  if (readback.length !== expectedRecords.length) {
    throw new Error(`多维表回读记录数量不一致，预期 ${expectedRecords.length}，实际 ${readback.length}`);
  }
  const actual = readback.map((record) => record.data || record);
  for (const expected of expectedRecords) {
    const matched = actual.some((item) => (
      item?.[overviewId] === expected[overviewId] &&
      (!expected[salesId] || item?.[salesId] === expected[salesId])
    ));
    if (!matched) throw new Error("多维表回读校验失败，字段值与写入值不一致");
  }
}

export function resetSealTableSchemaCache() {
  cachedSchema = null;
  cachedAt = 0;
}




