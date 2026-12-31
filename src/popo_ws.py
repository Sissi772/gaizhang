"""POPO long-connection bridge for the AE seal bot.

Forward OA-group events, registration commands from all groups and opt-in private requests.
"""

import html
import json
import logging
import os
import sys
import urllib.request
import time
import re
import threading

from popo_sdk import EventDispatcher, PopoWsClient


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    stream=sys.stdout,
)


def load_dotenv():
    env_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), ".env")
    if not os.path.exists(env_path):
        return
    with open(env_path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())


load_dotenv()

GROUP_TID = os.getenv("POPO_GROUP_TID", "8232468")
TABLE_ENABLED = os.getenv("SEAL_TABLE_ENABLED", "").strip().lower() == "true"
BOT_NAMES = {"盖章小能手", "盖章小助手", os.getenv("POPO_BOT_NAME", "").strip()} - {""}
FORWARD_URL = os.getenv("AE_WS_FORWARD_URL", "http://127.0.0.1:8797")
APP_KEY = os.getenv("POPO_APP_KEY", "")
APP_SECRET = os.getenv("POPO_APP_SECRET", "")
AES_KEY = os.getenv("POPO_AES_KEY", "")
RECEIVE_ALL_MESSAGES = os.getenv("POPO_RECEIVE_ALL_MESSAGES", "true").strip().lower() in {"1", "true", "yes", "on"}
PRIVATE_ENABLED = TABLE_ENABLED and os.getenv("POPO_PRIVATE_SEAL_ENABLED", "").strip().lower() == "true"
PENDING_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "work", "ws-pending")


def as_payload(event):
    data = event.event_data
    return {
        "eventType": getattr(event.event_type, "value", str(event.event_type)),
        "eventData": {
            "msgType": data.msg_type,
            "uuid": data.uuid,
            "from": data.from_,
            "to": getattr(data, "to", ""),
            "notify": getattr(data, "notify", ""),
            "context": getattr(data, "context", ""),
            "content": getattr(data, "content", ""),
            "text": getattr(data, "text", ""),
            "addtime": getattr(data, "addtime", ""),
            "sessionType": getattr(data, "session_type", ""),
            "sessionId": getattr(data, "session_id", ""),
            "atType": getattr(data, "at_type", ""),
            "atList": getattr(data, "at_list", []),
            "robotIds": getattr(data, "robot_ids", []),
            "quoteInfo": getattr(data, "quote_info", None),
            "quoteInfos": getattr(data, "quote_infos", []),
            "quotedMsg": getattr(data, "quoted_msg", None) or getattr(data, "quotedMsg", None),
            "quoteUuid": getattr(data, "quote_uuid", "") or getattr(data, "quote_msg_id", ""),
            "fileInfo": getattr(data, "file_info", None),
            "fileName": getattr(data, "file_name", ""),
            "fileId": getattr(data, "file_id", ""),
            "fileInfos": getattr(data, "file_infos", []),
            "files": getattr(data, "files", []),
            "attachments": getattr(data, "attachments", []),
            "audioInfo": getattr(data, "audio_info", None),
            "videoInfo": getattr(data, "video_info", None),
            "mergeList": getattr(data, "merge_list", []),
            "mergeTitle": getattr(data, "merge_title", ""),
            "enhanceNotify": getattr(data, "enhance_notify", ""),
            "timetag": getattr(data, "timetag", 0),
            "robotId": getattr(data, "robot_id", ""),
            "fromName": getattr(data, "from_name", ""),
            "senderName": getattr(data, "sender_name", ""),
        },
    }


def post_payload(payload):
    request = urllib.request.Request(
        FORWARD_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        if response.status >= 300:
            raise RuntimeError(f"AE receiver returned HTTP {response.status}")


def safe_name(value):
    return re.sub(r"[^0-9A-Za-z_.-]+", "_", str(value or "event"))[:120]


def spool_payload(payload_obj):
    os.makedirs(PENDING_DIR, exist_ok=True)
    data = payload_obj.get("eventData", {})
    uuid = safe_name(data.get("uuid"))
    path = os.path.join(PENDING_DIR, f"{int(time.time() * 1000)}-{uuid}.json")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload_obj, handle, ensure_ascii=False)
    os.replace(tmp, path)
    print(f"[ae-ws] spooled pending event {path}", file=sys.stderr, flush=True)


def replay_pending_once():
    if not os.path.isdir(PENDING_DIR):
        return
    for name in sorted(os.listdir(PENDING_DIR)):
        if not name.endswith(".json"):
            continue
        path = os.path.join(PENDING_DIR, name)
        try:
            with open(path, "rb") as handle:
                payload = handle.read()
            post_payload(payload)
            os.remove(path)
            print(f"[ae-ws] replayed pending event {name}", flush=True)
        except Exception as exc:
            print(f"[ae-ws] pending replay failed for {name}: {exc}", file=sys.stderr, flush=True)
            return


def replay_loop():
    while True:
        try:
            replay_pending_once()
        except Exception as exc:
            print(f"[ae-ws] replay loop error: {exc}", file=sys.stderr, flush=True)
        time.sleep(15)


def forward(event):
    data = event.event_data
    group_id = str(getattr(data, "session_id", "") or getattr(data, "to", "") or "").strip()
    if not group_id:
        return
    payload = as_payload(event)
    if group_id != GROUP_TID:
        # Only forward candidate commands from other groups, not their ordinary chat or files.
        fields = payload["eventData"]
        if not TABLE_ENABLED or not any(is_group_candidate(fields[key]) for key in ("text", "content", "context", "notify")):
            return
    print(
        f"[ae-ws] event type={getattr(event.event_type, 'value', event.event_type)} "
        f"uuid={data.uuid} session={group_id} msg_type={data.msg_type}",
        flush=True,
    )
    forward_payload(payload)


def is_group_candidate(value):
    if not isinstance(value, str):
        return False
    text = re.sub(r"<[^>]+>", "", html.unescape(value))
    return any(f"@{name}" in text for name in BOT_NAMES) or ("盖章小能手" in text and "加急" in text)


def is_private_registration_text(value):
    if not isinstance(value, str):
        return False
    text = re.sub(r"<br\s*/?>|</(?:p|div)>", "\n", html.unescape(value), flags=re.I)
    text = re.sub(r"</?(?:p|div|span|a|b|strong|font|HLT)\b[^>]*>", "", text, flags=re.I).strip()
    return (("盖章小能手" in text and "加急" in text)
            or text.startswith("盖章小能手")
            or re.search(r"盖章小(?:能手|助手)[\s:：,，、-]*(?:请\s*)?(?:帮我\s*)?取消盖章[。！!，,\s]*$", text)
            or re.match(r"^盖章(?:小助手)?(?:$|\s*(?:销售|客户(?:名称)?|文件类型)\s*[:：])", text))


def forward_private(event):
    if not PRIVATE_ENABLED:
        return
    payload = as_payload(event)
    data = payload["eventData"]
    # Registration only uses the attachments embedded in the command itself.
    if not any(is_private_registration_text(data[k]) for k in ("text", "content", "context", "notify")):
        return
    payload["channel"] = "private"
    forward_payload(payload)


def sdk_json(value):
    if hasattr(value, "model_dump"):
        return value.model_dump(by_alias=True, mode="json")
    if hasattr(value, "value"):
        return value.value
    if hasattr(value, "__dict__"):
        return {key: item for key, item in vars(value).items() if not key.startswith("_")}
    raise TypeError(f"Unsupported SDK field: {type(value).__name__}")


def forward_payload(payload_obj):
    payload = json.dumps(payload_obj, ensure_ascii=False, default=sdk_json).encode("utf-8")
    for attempt in range(1, 4):
        try:
            post_payload(payload)
            return
        except Exception as exc:
            if attempt == 3:
                print(f"[ae-ws] forward failed after {attempt} attempts: {exc}", file=sys.stderr, flush=True)
                spool_payload(json.loads(payload))
            else:
                print(f"[ae-ws] forward retry {attempt}/2: {exc}", file=sys.stderr, flush=True)
                time.sleep(attempt)


def register_message_handler(dispatcher):
    # File messages are often sent as ordinary group messages after the user
    # mentions the bot. Prefer the SDK's all-group-message callback when it is
    # available, and fall back to the established @bot callback otherwise.
    if RECEIVE_ALL_MESSAGES:
        for method_name in (
            "on_group_message",
            "on_group_message_received",
            "on_group_msg",
        ):
            handler = getattr(dispatcher, method_name, None)
            if callable(handler):
                handler(forward)
                print(f"[ae-ws] subscribed to {method_name}", flush=True)
                return method_name
    handler = getattr(dispatcher, "on_group_at_message", None)
    if not callable(handler):
        raise RuntimeError("POPO SDK does not expose a supported group message callback")
    handler(forward)
    print("[ae-ws] subscribed to on_group_at_message; ordinary file messages may need SDK support", flush=True)
    return "on_group_at_message"


def register_private_handler(dispatcher):
    for name in ("on_p2p_message", "on_single_message", "on_private_message", "on_direct_message",
                 "on_p2p_message_received", "on_single_chat_message", "on_personal_message",
                 "on_p2p_msg", "on_single_msg", "on_private_msg"):
        handler = getattr(dispatcher, name, None)
        if callable(handler):
            try:
                handler(forward_private)
            except (TypeError, NotImplementedError):
                continue
            print(f"[ae-ws] private callback registered: {name}", flush=True)
            return name
    available = sorted(name for name in dir(dispatcher) if name.startswith("on_"))
    print(f"[ae-ws] private callback unavailable. SDK callbacks: {available}", file=sys.stderr, flush=True)
    return None


def main():
    if "--check-private" in sys.argv:
        # No token requests or live connections during SDK inspection.
        print(f"[ae-ws] private registration enabled={PRIVATE_ENABLED}", flush=True)
        raise SystemExit(0 if register_private_handler(EventDispatcher()) else 1)
    missing = [name for name, value in {
        "POPO_APP_KEY": APP_KEY,
        "POPO_APP_SECRET": APP_SECRET,
        "POPO_AES_KEY": AES_KEY,
    }.items() if not value]
    if missing:
        raise SystemExit("缺少长连接配置: " + ", ".join(missing))

    threading.Thread(target=replay_loop, daemon=True).start()
    dispatcher = EventDispatcher()
    register_message_handler(dispatcher)
    if PRIVATE_ENABLED:
        register_private_handler(dispatcher)
    else:
        print("[ae-ws] private registration disabled; check POPO_PRIVATE_SEAL_ENABLED and SEAL_TABLE_ENABLED", flush=True)
    print(f"[ae-ws] OA group={GROUP_TID}, all-group registration={TABLE_ENABLED}; forwarding to {FORWARD_URL}", flush=True)
    # The SDK normally reconnects by itself, but a terminal client exit or an
    # unexpected SDK exception must not silently disable the subscription.
    delay = 2
    while True:
        client = PopoWsClient(
            app_key=APP_KEY,
            app_secret=APP_SECRET,
            aes_key=AES_KEY,
            event_dispatcher=dispatcher,
        )
        try:
            client.start()
            print("[ae-ws] client stopped; restarting", flush=True)
            delay = 2
        except KeyboardInterrupt:
            raise
        except Exception as exc:
            print(f"[ae-ws] client crashed: {exc!r}; restarting", file=sys.stderr, flush=True)
        time.sleep(delay)
        delay = min(delay * 2, 60)


if __name__ == "__main__":
    main()
