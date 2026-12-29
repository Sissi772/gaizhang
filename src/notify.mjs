import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config, resolveWorkspace } from "./config.mjs";

const tokenCachePath = resolveWorkspace("work", "robot-token.json");

export async function sendTeamText(text, receiver) {
  return sendViaRobotHttp(text, receiver);
}

export async function sendTeamImage(imagePath) {
  const fileKey = await uploadRobotFile(imagePath);
  return sendRobotPayload({
    receiver: config.groupTid,
    msgType: "image",
    message: { fileKey },
  });
}

export async function sendTeamFile(filePath) {
  const fileKey = await uploadRobotFile(filePath);
  return sendRobotPayload({
    receiver: config.groupTid,
    msgType: "file",
    message: { fileKey },
  });
}

async function sendViaRobotHttp(text, receiver) {
  return sendRobotPayload({
    receiver: receiver || config.groupTid,
    msgType: "text",
    message: {
      content: text,
    },
  });
}

export async function sendRobotPayload(payload) {
  const url = config.robotSendUrl || `${config.robotApiBase.replace(/\/$/, "")}/open-apis/robots/v1/im/send-msg`;
  let token = await getRobotAccessToken();
  let json = await postRobotJson(url, token, payload);
  if (Number(json?.errcode || json?.status) === 42001) {
    token = await getRobotAccessToken({ forceRefresh: true });
    json = await postRobotJson(url, token, payload);
  }
  if (json?.errcode !== undefined && Number(json.errcode) !== 0) {
    throw new Error(`Robot HTTP send rejected: ${json.errcode} ${json.errmsg || ""}`.trim());
  }
  if (json?.ok === false || json?.code?.includes?.("ERROR")) {
    throw new Error(`Robot HTTP send rejected: ${json.code || json.message || "unknown"}`);
  }
  return json;
}

export async function uploadRobotFile(filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`Screenshot file does not exist: ${filePath}`);
  const buffer = fs.readFileSync(filePath);
  const fileName = path.basename(filePath);
  const fileType = path.extname(fileName).replace(/^\./, "").toLowerCase() || "png";
  const fileMd5 = crypto.createHash("md5").update(buffer).digest("hex");
  let token = await getRobotAccessToken();
  let registered = await postRobotJson(`${config.robotApiBase.replace(/\/$/, "")}/open-apis/robots/v1/im/file`, token, {
    fileType,
    fileName,
    fileMd5,
  });
  if (Number(registered?.errcode || registered?.status) === 42001) {
    token = await getRobotAccessToken({ forceRefresh: true });
    registered = await postRobotJson(`${config.robotApiBase.replace(/\/$/, "")}/open-apis/robots/v1/im/file`, token, {
      fileType,
      fileName,
      fileMd5,
    });
  }
  if (Number(registered?.errcode ?? 0) !== 0) {
    throw new Error(`Robot file register rejected: ${registered.errcode} ${registered.errmsg || ""}`.trim());
  }
  const { fileKey, uploadUrl } = registered.data || {};
  if (!fileKey || !uploadUrl) throw new Error("Robot file register response did not include fileKey/uploadUrl");

  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mimeForFileType(fileType) }), fileName);
  const uploadResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: { "Open-Access-Token": token },
    body: form,
  });
  const uploadBody = await uploadResponse.text();
  if (!uploadResponse.ok) throw new Error(`Robot file upload failed: HTTP ${uploadResponse.status}`);
  if (uploadBody.trim()) {
    try {
      const uploadJson = JSON.parse(uploadBody);
      if (Number(uploadJson.errcode ?? uploadJson.status ?? 0) !== 0) {
        throw new Error(`Robot file upload rejected: ${uploadJson.errcode ?? uploadJson.status} ${uploadJson.errmsg || uploadJson.message || ""}`.trim());
      }
    } catch (error) {
      if (error.message.startsWith("Robot file upload rejected")) throw error;
    }
  }
  return fileKey;
}

function mimeForFileType(fileType) {
  return {
    bmp: "image/bmp",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    gif: "image/gif",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    pdf: "application/pdf",
    png: "image/png",
    xls: "application/vnd.ms-excel",
    xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }[fileType] || "application/octet-stream";
}

export async function postRobotJson(url, token, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Open-Access-Token": token,
    },
    body: JSON.stringify(payload),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Robot HTTP send failed: HTTP ${response.status}`);
  try {
    return JSON.parse(body);
  } catch (error) {
    return { ok: true, raw: body };
  }
}

export async function getRobotAccessToken({ forceRefresh = false } = {}) {
  if (config.robotAccessToken && !forceRefresh) return config.robotAccessToken;

  const cached = readTokenCache();
  const now = Date.now();
  if (!forceRefresh && cached?.accessToken && Number(cached.accessExpiredAt || 0) - now > 5 * 60 * 1000) {
    return cached.accessToken;
  }

  if (cached?.refreshToken && Number(cached.refreshExpiredAt || 0) - now > 5 * 60 * 1000) {
    try {
      const refreshed = await requestRobotToken("/open-apis/robots/v1/token/refresh", {
        appKey: config.popoApp.key,
        refreshToken: cached.refreshToken,
      });
      writeTokenCache(refreshed);
      return refreshed.accessToken;
    } catch (error) {
      if (!/42002/.test(error.message)) throw error;
    }
  }

  if (!config.popoApp.key || !config.popoApp.secret) {
    throw new Error("POPO_APP_KEY/POPO_APP_SECRET are not configured");
  }
  const token = await requestRobotToken("/open-apis/robots/v1/token", {
    appKey: config.popoApp.key,
    appSecret: config.popoApp.secret,
  });
  writeTokenCache(token);
  return token.accessToken;
}

async function requestRobotToken(pathname, body) {
  const url = `${config.robotApiBase.replace(/\/$/, "")}${pathname}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Robot token failed: HTTP ${response.status}`);
  const json = JSON.parse(text);
  const code = Number(json.errcode ?? json.status ?? 0);
  if (code !== 0) throw new Error(`Robot token rejected: ${code} ${json.errmsg || json.message || ""}`.trim());
  if (!json.data?.accessToken) throw new Error("Robot token response did not include accessToken");
  return json.data;
}

function readTokenCache(file = tokenCachePath) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeTokenCache(token, file = tokenCachePath) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(token, null, 2), "utf8");
}
