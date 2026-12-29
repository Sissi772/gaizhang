import { spawn } from "node:child_process";
import { config } from "./config.mjs";

export function invokePopoTool(tool, params = [], timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [config.fabricCliEntry, "call", "--tool", tool, ...params], {
      cwd: config.workspace,
      windowsHide: true,
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error(`popo-cli ${tool} exited ${code}: ${stderr || stdout}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`popo-cli ${tool} returned invalid JSON: ${error.message}`));
      }
    });
  });
}
