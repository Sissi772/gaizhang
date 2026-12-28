import path from "node:path";
import { createOaDraft } from "./oa.mjs";
import { sendTeamText } from "./notify.mjs";

const batches = [
  {
    triggerId: "authorized-2026-09-11-318784-312980",
    supplier: "有道（香港）有限公司",
    files: [
      "C:\\Users\\liuqianyu03\\Documents\\Codex\\2026-08-17\\ni\\outputs\\normalized\\#318784 【H55NA】第五人格海外2026IVL赛事日本地区转播 (1).xlsx",
      "C:\\Users\\liuqianyu03\\Documents\\Codex\\2026-08-17\\ni\\outputs\\【结算】#312980【G66na海外明日之后】5月庄园大版本推广传播需求-5月-R1.xlsx",
    ],
    currencies: ["JPY", "USD"],
  },
  {
    triggerId: "authorized-2026-09-11-308542",
    supplier: "网易有道渡舟信息技术（广州）有限公司",
    files: [
      "C:\\Users\\liuqianyu03\\Documents\\Codex\\2026-08-17\\ni\\outputs\\【结算】#308542 【素材制作】H55NA-2026年周年庆线下活动品牌素材&新角色KV素材制作.xlsx",
    ],
    currencies: ["美元"],
  },
];

const submitted = [];
for (const batch of batches) {
  const result = await createOaDraft({
    supplier: batch.supplier,
    files: batch.files,
    triggerId: batch.triggerId,
    waitForConfirm: false,
  });
  submitted.push({ ...batch, ...result });
}

const lines = ["已提交。"];
for (const item of submitted) {
  if (item.requestNo) lines.push(`OA 单据编号：${item.requestNo}`);
  if (item.requestid) lines.push(`requestid：${item.requestid}`);
  lines.push(`盖章主体：${item.supplier}`);
  for (let i = 0; i < item.files.length; i += 1) {
    lines.push(`- ${path.basename(item.files[i])}：币种 ${item.currencies[i] || "未识别"}`);
  }
}
await sendTeamText(lines.join("\n"));
console.log(JSON.stringify({ ok: true, submitted }, null, 2));
