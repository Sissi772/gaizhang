import { config } from "./src/config.mjs";
import { spawn } from "node:child_process";
function invoke(tool, params) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [config.fabricCliEntry, "call", "--tool", tool, ...params], { cwd: config.workspace, windowsHide: true, env: process.env });
    let out = "", err = "";
    child.stdout.on("data", c => out += c);
    child.stderr.on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => { console.log("exit", code, "stderr", err.slice(0,500)); resolve(out); });
  });
}
const raw = await invoke("popo_message_search", ["query=盖章","type=1","page=0","pageSize=20","msgType=0"]);
console.log("RAW:", raw.slice(0, 2000));
