export function parseFirstJson(text) {
  const start = String(text || "").search(/[\[{]/);
  if (start < 0) throw new Error(`No JSON found in output: ${String(text || "").slice(0, 300)}`);
  return JSON.parse(String(text).slice(start));
}

export function unwrapFabric(payload) {
  let node = payload;
  for (let i = 0; i < 8; i += 1) {
    if (node && typeof node === "object" && "data" in node) node = node.data;
  }
  return node;
}
