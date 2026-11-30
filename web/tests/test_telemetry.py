"""Regression coverage for the browser telemetry HTTP handler and JSON output."""

import importlib.util
import io
import json
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch


with patch.dict("sys.modules", {"aind_data_access_api.document_db": Mock()}):
    spec = importlib.util.spec_from_file_location("docdb_proxy", Path(__file__).parents[1] / "docdb_proxy.py")
    proxy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(proxy)


class TelemetryTests(unittest.TestCase):
    """Exercise event validation and serialization without external data services."""

    def setUp(self):
        """Use a small allow-list fixture and an isolated output stream."""
        self.pages = patch.object(proxy, "TELEMETRY_PAGES", {"/search", "/view", "/smartspim"})
        self.pages.start()
        self.addCleanup(self.pages.stop)
        self.output = io.StringIO()
        self.stream = patch.object(proxy.telemetry_handler, "stream", self.output)
        self.stream.start()
        self.addCleanup(self.stream.stop)
        self.event = {
            "message": "Page opened", "page": "/search",
            "browser_id": "de12d53e-d7a9-47eb-9b0f-4c055561d609",
        }

    def request(self, body, length=None, user_agent=""):
        """Dispatch a telemetry request with an in-memory HTTP body."""
        handler = proxy.DocDbProxyHandler.__new__(proxy.DocDbProxyHandler)
        handler.path = "/telemetry"
        handler.headers = {
            "Content-Length": str(len(body) if length is None else length), "User-Agent": user_agent,
        }
        handler.rfile = io.BytesIO(body)
        handler._respond = Mock()
        handler.do_POST()
        return handler._respond.call_args.args[0]

    def test_serialized_info_event(self):
        """Write one unprefixed JSON line with the required server-owned fields."""
        self.assertEqual(self.request(json.dumps(self.event).encode()), 200)
        lines = self.output.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        record = json.loads(lines[0])
        self.assertEqual(record, {**self.event, "timestamp": record["timestamp"],
                                  "level": "INFO", "software_name": "zombie",
                                  "bot_suspected": False, "bot_signals": []})
        self.assertIsNotNone(datetime.fromisoformat(record["timestamp"]).tzinfo)

    def test_bot_signals(self):
        """Flag automation and known bot signatures while retaining every valid event."""
        for webdriver, user_agent, signals in [
            (True, "Mozilla/5.0 Chrome/140.0", ["webdriver"]),
            (False, "Mozilla/5.0 (compatible; Googlebot/2.1)", ["known_bot_user_agent"]),
            (True, "Mozilla/5.0 HeadlessChrome/140.0", ["webdriver", "known_bot_user_agent"]),
            (False, "curl/8.0", ["known_bot_user_agent"]),
            (False, "Mozilla/5.0 Chrome/140.0", []),
            (False, "CustomResearchBrowser/1.0", []),
        ]:
            with self.subTest(webdriver=webdriver, user_agent=user_agent):
                self.output.seek(0)
                self.output.truncate()
                event = {**self.event, "webdriver": webdriver}
                self.assertEqual(self.request(json.dumps(event).encode(), user_agent=user_agent), 200)
                record = json.loads(self.output.getvalue())
                self.assertEqual(record["bot_suspected"], bool(signals))
                self.assertEqual(record["bot_signals"], signals)
                self.assertNotIn("webdriver", record)
                self.assertNotIn("user_agent", record)

    def test_search_and_selection_fields(self):
        """Keep search summaries and selected identifiers structured."""
        search = {**self.event, "message": "Search filters changed", "filter_fields": ["subject_id"],
                  "result_count": 3, "query_builder": False}
        self.assertEqual(self.request(json.dumps(search).encode()), 200)
        selection = {**self.event, "page": "/view", "message": "View selection changed",
                     "subject_id": "123456", "project_name": "Project", "asset_name": "asset\nname"}
        self.assertEqual(self.request(json.dumps(selection).encode()), 200)
        records = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertEqual(records[0]["filter_fields"], ["subject_id"])
        self.assertEqual(records[1]["asset_name"], "asset\nname")

    def test_rejects_invalid_or_unapproved_events(self):
        """Reject hidden pages, unexpected fields, malformed bodies, and invalid IDs."""
        invalid = [
            {**self.event, "page": "/record"}, {**self.event, "browser_id": "not-a-uuid"},
            {**self.event, "message": "Arbitrary text"}, {**self.event, "url": "secret"},
            {**self.event, "message": "Search filters changed", "page": "/view"},
            {**self.event, "webdriver": "false"}, {**self.event, "bot_suspected": False},
            {**self.event, "message": "Search filters changed", "filter_fields": ["raw query"],
             "result_count": 1, "query_builder": False}, [], {**self.event, "page": []},
        ]
        for event in invalid:
            with self.subTest(event=event):
                self.assertEqual(self.request(json.dumps(event).encode()), 400)
        self.assertEqual(self.request(b"{"), 400)
        self.assertEqual(self.request(b"{}", length=8193), 413)
        self.assertEqual(self.output.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
