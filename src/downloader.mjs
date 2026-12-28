import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { config, resolveWorkspace } from "./config.mjs";
import { getRobotAccessToken } from "./notify.mjs";

function safeName(name) {
  return String(name || `popo-file-${Date.now()}.xlsx`)
    .replace(/<\/?HLT>/g, "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
}

export function extractFileName(message) {
  const raw = message.raw || message;
  const blob = JSON.stringify(raw).replace(/<\/?HLT>/g, "");
  const direct =
    raw.fileInfo?.name ||
    raw.quoteInfo?.fileName ||
    raw.fileName ||
    raw.filename ||
    raw.name ||
    raw.title ||
    raw.fname ||
    raw.attachName ||
    raw.context;
  const matched = blob.match(/【结算】[^"\\]+?\.xls[xm]?/i) || blob.match(/[^"\\/:*?<>|]+\.xls[xm]?/i);
  return safeName(matched?.[0] || direct);
}

export async function downloadMessageFile(message) {
  const fileName = extractFileName(message);
  const raw = message.raw || {};
  const output = resolveWorkspace("outputs", fileName);
  if (raw.localPath && fs.existsSync(raw.localPath)) {
    if (fs.existsSync(output)) return output;
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(raw.localPath, output);
    return output;
  }
  const fileId = extractFileId(raw);
  if (!fileId) {
    throw new Error(`无法下载 ${fileName}。群文件消息缺少 fileId，已暂停，不能使用本地文件兜底。messageId=${message.id}`);
  }
  if (fs.existsSync(output)) return output;
  fs.mkdirSync(path.dirname(output), { recursive: true });

  await downloadByRobotFileId({ fileId, uid: raw.from || message.sender || config.popoDownloadUid, output });
  if (fs.existsSync(output)) return output;

  throw new Error(`无法下载 ${fileName}。机器人 fileId 下载后未生成文件。messageId=${message.id}`);
}

function extractFileId(raw) {
  return raw.fileInfo?.fileId ||
    raw.quoteInfo?.fileId ||
    raw.fileId ||
    raw.fileID ||
    raw.fid ||
    raw.ufid ||
    "";
}

async function downloadByRobotFileId({ fileId, uid, output }) {
  if (!fileId) throw new Error("POPO 文件下载缺少 fileId");
  let token = await getRobotAccessToken();
  const base = config.robotApiBase.replace(/\/$/, "");
  async function getDownloadUrl(token) {
    const newUrl = new URL(base + "/open-apis/robots/v1/im/file/" + encodeURIComponent(fileId) + "/download");
    const res = await fetch(newUrl, { headers: { "Open-Access-Token": token } });
    const text = await res.text();
    if (!res.ok) throw new Error("Robot file download link failed: HTTP " + res.status);
    let json;
    try { json = JSON.parse(text); } catch { throw new Error("Robot file download link returned non-JSON"); }
    const code = Number(json.errcode ?? json.status ?? 0);
    if (code !== 0) throw new Error("Robot file download link rejected: " + code + " " + (json.errmsg || json.message || "").trim());
    const url = json.data?.downloadUrl || json.data?.url;
    if (!url) throw new Error("Robot file download response did not include downloadUrl");
    return url;
  }
  let downloadUrl;
  try {
    downloadUrl = await getDownloadUrl(token);
  } catch (e) {
    if (/42001/.test(e.message)) {
      token = await getRobotAccessToken({ forceRefresh: true });
      downloadUrl = await getDownloadUrl(token);
    } else {
      throw e;
    }
  }
  const fileResponse = await fetch(downloadUrl);
  if (!fileResponse.ok) throw new Error("Robot file binary download failed: HTTP " + fileResponse.status);
  if (!fileResponse.body) throw new Error("Robot file binary download returned an empty body");
  await pipeline(Readable.fromWeb(fileResponse.body), fs.createWriteStream(output));
}
