import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseFirstJson } from "./json.mjs";
import { resolveWorkspace } from "./config.mjs";

const pythonExe =
  process.env.CODEX_PYTHON ||
  "C:\\Users\\liuqianyu03\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\python\\python.exe";
const helper = new URL("./excel_tools.py", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const slimScript = new URL("./excel_slim.ps1", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const preserveSlimScript = new URL("./slim_xlsx_preserve.py", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExe, [helper, ...args], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`python exited ${code}\n${stderr}`));
      else resolve(parseFirstJson(stdout));
    });
  });
}

function runPowerShell(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", slimScript, ...args], {
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`powershell exited ${code}\n${stderr}`));
      else resolve(parseFirstJson(stdout));
    });
  });
}

export async function normalizeExcelIfNeeded(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > 20 * 1024 * 1024 && /\.xls[xm]?$/i.test(filePath)) {
    // Keep the original POPO download immutable; the reduced copy belongs to
    // the bot workspace so it can be attached for confirmation.
    const normalizedPath = resolveWorkspace("outputs", "normalized", path.basename(filePath));
    fs.mkdirSync(path.dirname(normalizedPath), { recursive: true });
    const child = spawn(pythonExe, [preserveSlimScript, filePath, normalizedPath], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    let stdout = "";
    let stderr = "";
    const result = await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(parseFirstJson(stdout)) : reject(new Error(`xlsx slimming failed: ${stderr}`)));
    });
    if (!fs.existsSync(normalizedPath)) throw new Error(`未生成超限文件副本：${path.basename(filePath)}`);
    if (result.originalTotal === null) throw new Error(`无法读取原文件合计金额：${path.basename(filePath)}`);
    return { normalized: true, normalizedPath, reducedTotal: result.originalTotal, ...result };
  }
  return { normalized: false };
}

export async function readSupplier(filePath) {
  if (!/\.xls[xm]?$/i.test(path.basename(filePath))) return "";
  const result = await runPython(["supplier", filePath]);
  return result.supplier || "";
}

export async function readCurrency(filePath) {
  if (!/\.xls[xm]?$/i.test(path.basename(filePath))) return "";
  const result = await runPython(["currency", filePath]);
  return result.currency || "";
}
