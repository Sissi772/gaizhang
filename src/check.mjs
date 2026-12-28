import { config } from "./config.mjs";
import { getRobotAccessToken } from "./notify.mjs";

console.log("[check] workspace", config.workspace);
console.log("[check] group", config.groupName, config.groupTid);
console.log("[check] bot", config.botName);
const token = await getRobotAccessToken();
console.log(token ? "[check] robot token ok" : "[check] robot token missing");
