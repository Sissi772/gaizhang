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
        patcher = patch.multiple(bridge, PRIVATE_ENABLED=True, TABLE_ENABLED=True, GROUP_TID="oa",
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
        bridge.forward_private(event("盖章小能手", msg_type=1))
        bridge.forward_private(event("盖章小能手 加急", msg_type=1))
        bridge.forward_private(event("盖章小能手\n客户：无\n文件类型：对账单", msg_type=171,
                                     file_info=SimpleNamespace(file_name="A.pdf")))
        bridge.forward_private(event("江娱报价单.doc", msg_type=171))
        bridge.forward_private(event("", msg_type=3, file_info=SimpleNamespace(file_name="B.pdf")))
        self.assertEqual(len(self.sent), 3)
        self.assertTrue(all(p["channel"] == "private" for p in self.sent))
        self.assertEqual(self.sent[-1]["eventData"]["fileInfo"]["file_name"], "A.pdf")

    def test_rich_forms_forwarded_for_prompt_and_registration(self):
        form = "<br />销售：杨巨成<br />客户：江娱<br />文件类型：报价单"
        bridge.forward_private(event("盖章" + form, msg_type=1))
        bridge.forward_private(event("[富文本]", content="<p>盖章小能手</p>" + form, msg_type=1))
        self.assertEqual(self.sent[0]["eventData"]["text"], "盖章" + form)
        self.assertIn("盖章小能手", self.sent[1]["eventData"]["content"])
        bridge.forward_private(event("盖章流程怎么走？", msg_type=1))
        self.assertEqual(len(self.sent), 2)

    def test_urgent_keywords_forwarded_without_private_wake(self):
        for text in ("麻烦盖章小能手加急", "加急<br /><span>盖章小能手</span>"):
            bridge.forward_private(event(text, msg_type=1))
            self.assertEqual(self.sent[-1]["eventData"]["text"], text)
        bridge.forward_private(event("加急", msg_type=1))
        self.assertEqual(len(self.sent), 2)

    def test_cancellation_keeps_the_original_message_reference(self):
        bridge.forward_private(event("盖章小助手，取消盖章", msg_type=211))
        self.assertEqual(self.sent[-1]["eventData"]["text"], "盖章小助手，取消盖章")
        bridge.forward_private(event("盖章小能手，帮我取消盖章", msg_type=211,
                                     quote_info=SimpleNamespace(uuid="source")))
        self.assertEqual(self.sent[-1]["eventData"]["quoteInfo"]["uuid"], "source")
        bridge.forward(event("@盖章小能手 取消盖章", msg_type=211, session_id="test",
                             quoted_msg=[{"content": "form", "time": "2026-01-01 10:04"}]))
        self.assertEqual(self.sent[-1]["eventData"]["quotedMsg"][0]["content"], "form")

    def test_group_commands_and_oa_files(self):
        for group in ("oa", "unknown"):
            bridge.forward(event("[富文本]", msg_type=1, session_id=group,
                                 content="<p>@<span>盖章小能手</span> 盖章 123456</p>"))
        bridge.forward(event("附件.xlsx", msg_type=171, session_id="unknown"))
        bridge.forward(event("@盖章小能手 盖章", msg_type=1, session_id=""))
        with patch.object(bridge, "TABLE_ENABLED", False):
            bridge.forward(event("@盖章小能手 盖章", msg_type=1, session_id="unknown"))
            bridge.forward(event("附件.xlsx", msg_type=171, session_id="oa"))
        self.assertEqual([p["eventData"]["sessionId"] for p in self.sent], ["oa", "unknown", "oa"])

    def test_isolation(self):
        bridge.forward_private(event("普通聊天", msg_type=1))
        self.assertEqual(self.sent, [])
        with patch.object(bridge, "PRIVATE_ENABLED", False):
            bridge.forward_private(event("盖章小能手", msg_type=1))
        bridge.forward(event("盖章小能手", msg_type=1, session_id="unknown"))
        bridge.forward(event("@盖章小能手 盖章", msg_type=1, session_id="test"))
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("channel", self.sent[0])


if __name__ == "__main__":
    unittest.main()
