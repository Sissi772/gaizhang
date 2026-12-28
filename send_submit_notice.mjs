import { sendTeamText } from "./src/notify.mjs";
const msgs = [
  "已提交\nOA单号：YDYZ2026101212696\nrequestid：2659681\nMPC：340480、324020\n主体：有道（香港）有限公司",
  "已提交\nOA单号：YDYZ2026101212697\nrequestid：2659684\nMPC：342072、327032\n主体：有道（香港）有限公司",
];
for (const m of msgs) {
  try {
    const r = await sendTeamText(m);
    console.log("OK", JSON.stringify(r));
  } catch (e) {
    console.log("ERR", e.message);
  }
}
