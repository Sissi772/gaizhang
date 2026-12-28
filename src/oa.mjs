import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";
import { registerPendingDraft, updatePendingDraft } from "./state.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendLog(file, message, extra) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${new Date().toISOString()} ${extra === undefined ? message : `${message} ${JSON.stringify(extra)}`}\n`,
    "utf8"
  );
}

export async function createOaDraft({ supplier, files, triggerId, waitForConfirm = true }) {
  const draftId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const workDir = path.join(config.workspace, "work", "oa-drafts");
  fs.mkdirSync(workDir, { recursive: true });
  const resultPath = path.join(workDir, `${draftId}.result.json`);
  const commandPath = path.join(workDir, `${draftId}.command.json`);
  const screenshotPath = path.join(workDir, `${draftId}.png`);
  const logPath = path.join(workDir, `${draftId}.log`);
  const request = {
    draftId,
    triggerId,
    workspace: config.workspace,
    oaWorkflowUrl: config.oaWorkflowUrl,
    oaBrowserProfile: config.oaBrowserProfile,
    oaChromeExe: config.oaChromeExe,
    supplier,
    files,
    resultPath,
    commandPath,
    screenshotPath,
    logPath,
    waitForConfirm,
  };
  registerPendingDraft({
    draftId,
    triggerId,
    supplier,
    files,
    resultPath,
    commandPath,
    screenshotPath,
    status: "creating",
  });
  appendLog(logPath, "PARENT_START", { supplier, files });
  const child = spawn(process.execPath, [fileURLToPath(new URL("./oaUpload.cjs", import.meta.url))], {
      env: { ...process.env, AE_OA_REQUEST_JSON: JSON.stringify(request) },
      windowsHide: false,
      detached: false,
      stdio: ["ignore", "ignore", "ignore"],
    });
  appendLog(logPath, "PARENT_SPAWNED", { pid: child.pid, execPath: process.execPath });
  updatePendingDraft(draftId, { pid: child.pid });
  child.unref();

  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    if (fs.existsSync(resultPath)) {
      const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
      if (result.status === "submitted" || (waitForConfirm && result.status === "waiting_confirm")) {
        updatePendingDraft(draftId, {
          status: result.status,
          attachments: result.attachments || [],
          operations: result.operations || [],
          url: result.url || "",
          requestNo: result.requestNo || "",
          requestid: result.requestid || "",
        });
        return {
          draftId,
          resultPath,
          commandPath,
          screenshotPath,
          status: result.status,
          requestNo: result.requestNo || "",
          requestid: result.requestid || "",
          operations: result.operations || [],
          attachments: result.attachments || [],
        };
      }
      if (result.status === "failed") {
        updatePendingDraft(draftId, { status: "failed", error: result.error || "OA upload failed" });
        throw new Error(result.error || "OA upload failed");
      }
    }
    await sleep(250);
  }
  throw new Error("Timed out waiting for OA draft upload result");
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

export function ensureDraftSubmit(draft, confirmMessageId) {
  fs.writeFileSync(draft.commandPath, JSON.stringify({ action: "submit", confirmMessageId }, null, 2), "utf8");
  if (processAlive(draft.pid)) return;
  const logPath = path.join(path.dirname(draft.resultPath), `${draft.draftId}.log`);
  const request = {
    draftId: draft.draftId,
    workspace: config.workspace,
    oaWorkflowUrl: draft.url || config.oaWorkflowUrl,
    oaBrowserProfile: config.oaBrowserProfile,
    oaChromeExe: config.oaChromeExe,
    supplier: draft.supplier,
    files: draft.files || [],
    attachments: draft.attachments || [],
    operations: draft.operations || [],
    resultPath: draft.resultPath,
    commandPath: draft.commandPath,
    screenshotPath: draft.screenshotPath,
    logPath,
    resumeOnly: true,
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL("./oaUpload.cjs", import.meta.url))], {
    env: { ...process.env, AE_OA_REQUEST_JSON: JSON.stringify(request) },
    windowsHide: false,
    detached: false,
    stdio: ["ignore", "ignore", "ignore"],
  });
  updatePendingDraft(draft.draftId, { pid: child.pid, status: "submit_requested", confirmMessageId });
  child.unref();
}
