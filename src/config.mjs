import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

const cwd = process.cwd();
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
loadDotEnv(path.join(cwd, ".env"));
loadDotEnv(path.join(cwd, "ae-bot", ".env"));

export const config = {
  workspace: process.env.WORKSPACE || projectRoot,
  groupName: process.env.POPO_GROUP_NAME || "海外AE",
  groupTid: process.env.POPO_GROUP_TID || "8232468",
  privateSealEnabled: String(process.env.POPO_PRIVATE_SEAL_ENABLED || "false").trim().toLowerCase() === "true",
  sealGroupTids: String(process.env.POPO_SEAL_GROUP_TID || "")
    .split(/[,，\s]+/)
    .map((value) => value.trim())
    .filter(Boolean),
  botName: process.env.POPO_BOT_NAME || "盖章小能手",
  botUid: process.env.POPO_BOT_UID || "",
  profileDir: process.env.POPO_PROFILE_DIR || "profile",
  // The poller runs with the mapped X: Node runtime so Fabric avoids Windows realpath restrictions.
  fabricCliEntry: process.env.POPO_FABRIC_CLI || path.join(path.dirname(process.execPath), "node_modules", "@fabric", "cli", "bin", "fabric.js"),
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MS || 60000),
  webhookPort: Number(process.env.AE_WEBHOOK_PORT || process.env.PORT || 8797),
  dryRun: String(process.env.DRY_RUN || "false").toLowerCase() === "true",
  oaWorkflowUrl: process.env.OA_WORKFLOW_URL,
  oaBrowserProfile: process.env.OA_BROWSER_PROFILE || "outputs\\pw-oa-shell-profile-liqian",
  oaChromeExe: process.env.OA_CHROME_EXE || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  popoApp: {
    id: process.env.POPO_APP_ID || "",
    key: process.env.POPO_APP_KEY || "",
    secret: process.env.POPO_APP_SECRET || "",
  },
  popoDownloadUid: process.env.POPO_DOWNLOAD_UID || process.env.POPO_OPERATOR_UID || "",
  robotApiBase: process.env.POPO_ROBOT_API_BASE || "https://open.popo.netease.com",
  robotAccessToken: process.env.POPO_OPEN_ACCESS_TOKEN || "",
  robotSendUrl: process.env.POPO_ROBOT_SEND_URL || "",
  sealTable: {
    enabled: String(process.env.SEAL_TABLE_ENABLED || "false").toLowerCase() === "true",
    dryRun: String(process.env.SEAL_TABLE_DRY_RUN || "true").toLowerCase() === "true",
    locationType: process.env.SEAL_TABLE_LOCATION_TYPE || "teamspace",
    documentId: process.env.SEAL_TABLE_DOCUMENT_ID || "1b8394684f6345d18d3923e5f6bdae66",
    datasheetId: process.env.SEAL_TABLE_DATASHEET_ID || "nodeb0c24c56-d0e2-4c9f-9c55-3f905fa4a7a0",
    fieldCacheMs: Number(process.env.SEAL_TABLE_FIELD_CACHE_MS || 5 * 60 * 1000),
  },
  sealRequestStatePath: process.env.SEAL_REQUEST_STATE_PATH || "",
  sealRequestTimeoutMs: Number(process.env.SEAL_REQUEST_TIMEOUT_MS || 2 * 60 * 1000),
};

export function resolveWorkspace(...parts) {
  return path.join(config.workspace, ...parts);
}
