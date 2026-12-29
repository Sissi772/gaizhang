"""Run with python -B src/test_popo_private.py. Never opens a POPO connection."""
import json
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {"popo_sdk": SimpleNamespace(EventDispatcher=object, PopoWsClient=object)}):
    import popo_ws as bridge


def event(text, **extra):
    data = SimpleNamespace(uuid="id", from_="alice@example.com", text=text, **extra)
    return SimpleNamespace(event_type="test", event_data=data)


class PrivateBridgeTest(unittest.TestCase):
    def setUp(self):
        self.sent = []
        patcher = patch.multiple(bridge, PRIVATE_ENABLED=True, ALLOWED_GROUPS={"test"},
                                 post_payload=lambda b: self.sent.append(json.loads(b)))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_registration(self):
        dispatcher = SimpleNamespace(on_group_at_message=Mock(), on_p2p_message=Mock())
        bridge.register_message_handler(dispatcher)
        bridge.register_private_handler(dispatcher)
        dispatcher.on_group_at_message.assert_called_once_with(bridge.forward)
        dispatcher.on_p2p_message.assert_called_once_with(bridge.forward_private)
        self.assertIsNone(bridge.register_private_handler(object()))

    def test_private_payloads(self):
        bridge.forward_private(event("盖章小助手", msg_type=1))
        bridge.forward_private(event("盖章小助手 加急", msg_type=1))
        bridge.forward_private(event("否", msg_type=1))
        bridge.forward_private(event("江娱报价单.doc", msg_type=171))
        bridge.forward_private(event("", msg_type=3, file_info=SimpleNamespace(file_name="A.pdf")))
        self.assertEqual(len(self.sent), 5)
        self.assertTrue(all(p["channel"] == "private" for p in self.sent))
        self.assertEqual(self.sent[-1]["eventData"]["fileInfo"]["file_name"], "A.pdf")

    def test_rich_forms_forwarded_for_prompt_and_registration(self):
        form = "<br />销售：杨巨成<br />客户：江娱<br />文件类型：报价单"
        bridge.forward_private(event("盖章" + form, msg_type=1))
        bridge.forward_private(event("[富文本]", content="<p>盖章小助手</p>" + form, msg_type=1))
        self.assertEqual(self.sent[0]["eventData"]["text"], "盖章" + form)
        self.assertIn("盖章小助手", self.sent[1]["eventData"]["content"])
        bridge.forward_private(event("盖章流程怎么走？", msg_type=1))
        self.assertNotIn("text", self.sent[-1]["eventData"])

    def test_urgent_keywords_forwarded_without_private_wake(self):
        for text in ("麻烦盖章小能手加急", "加急<br /><span>盖章小能手</span>"):
            bridge.forward_private(event(text, msg_type=1))
            self.assertEqual(self.sent[-1]["eventData"]["text"], text)
        bridge.forward_private(event("加急", msg_type=1))
        self.assertNotIn("text", self.sent[-1]["eventData"])

    def test_isolation(self):
        bridge.forward_private(event("普通聊天", msg_type=1))
        marker = self.sent.pop()
        self.assertEqual(marker["channel"], "private")
        self.assertEqual(set(marker["eventData"]), {"uuid", "from", "timetag"})
        with patch.object(bridge, "PRIVATE_ENABLED", False):
            bridge.forward_private(event("盖章小助手", msg_type=1))
        bridge.forward(event("盖章小助手", msg_type=1, session_id="unknown"))
        bridge.forward(event("@盖章小助手 盖章", msg_type=1, session_id="test"))
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("channel", self.sent[0])


if __name__ == "__main__":
    unittest.main()
