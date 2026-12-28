import { searchRecentSealTriggers } from "./src/messages.mjs";
const msgs = await searchRecentSealTriggers();
const out = msgs.map(m => ({
  id: m.id,
  sender: m.sender,
  text: m.text,
  timetag: m.timetag,
  time: m.timetag ? new Date(Number(m.timetag)).toISOString() : "",
}));
console.log(JSON.stringify(out, null, 2));
