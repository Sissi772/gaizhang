import path from "node:path";

// The OA batch writes real rows for matched MPC files even when the webhook
// keeps the interactive registration path in preview mode.
process.env.SEAL_TABLE_DRY_RUN = "false";

const { config } = await import("./config.mjs");
const { createSealRecords } = await import("./sealTable.mjs");

function projectFromName(name) {
  const match = String(name).match(/\b([A-Za-z]{1,3}\d{1,3})NA\b/i);
  return match ? match[1].toUpperCase() : "网易游戏";
}

const files = process.argv.slice(2).map((file) => path.resolve(file));
if (!files.length) {
  console.error("usage: node src/registerMpcToTable.mjs <file1.xlsx> [file2.xlsx ...]");
  process.exit(1);
}

if (!config.sealTable.enabled) {
  console.error("SEAL_TABLE_ENABLED is not true");
  process.exit(1);
}

const rows = files.map((file) => ({
  overview: path.basename(file),
  project: projectFromName(path.basename(file)),
  progress: "OA流程中",
  originalFileName: path.basename(file),
  sourceMessageId: "",
}));

const result = await createSealRecords(rows);
console.log(JSON.stringify(result, null, 2));
