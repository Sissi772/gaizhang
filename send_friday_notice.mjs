import { sendTeamText } from "./src/notify.mjs";
const msg = "已提交\nOA单号：YDYZ2026102612873\nrequestid：2661730\nMPC：344654、344597\n主体：有道（香港）有限公司";
try {
  const r = await sendTeamText(msg);
  console.log("OK", JSON.stringify(r));
} catch (e) {
  console.log("ERR", e.message);
}
