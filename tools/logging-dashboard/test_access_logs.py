"""Exercise the local viewer's CloudWatch results, scope, and localhost boundary."""

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from access_logs import (
    ACCOUNT_ID, ANALYTICS_LIMIT, CloudWatchLogs, DashboardHandler, insights_query, parse_records, query_options,
)


def result_row(event):
    """Represent the field/value format returned by Logs Insights."""
    return [{"field": "@message", "value": json.dumps(event)},
            {"field": "@logStream", "value": "ecs/portal/task"}]


class QueryTests(unittest.TestCase):
    """Check bounded queries and decoding against representative AWS responses."""

    def test_options(self):
        """Reject arbitrary windows, duplicate options, and unsupported parameters."""
        base = "start=1795910400&end=1796515200"
        self.assertEqual(query_options(base), (1795910400, 1796515200, "accesses", False))
        self.assertEqual(query_options(base + "&kind=all&bots=1"), (1795910400, 1796515200, "all", True))
        for query in ("", "start=-1&end=3", base + "&kind=sql", base + "&bots=yes", base + "&start=1"):
            with self.subTest(query=query), self.assertRaises(ValueError):
                query_options(query)

    def test_newest_first_and_filters(self):
        """Sort globally before limiting and make bot and activity inclusion explicit."""
        query = insights_query("accesses", False)
        self.assertIn('message = "Page opened"', query)
        self.assertIn("bot_suspected = 0", query)
        self.assertTrue(query.endswith("sort @timestamp desc | limit 200"))
        all_events = insights_query("all", True)
        self.assertNotIn("bot_suspected", all_events)
        self.assertNotIn('message = "Page opened"', all_events)

    def test_parse_records(self):
        """Keep only structured Zombie events, in the server-sorted order."""
        recent = {"software_name": "zombie", "timestamp": "2026-11-30T18:00:00Z", "page": "/search"}
        older = {**recent, "timestamp": "2026-11-30T17:00:00Z", "page": "/view"}
        recent_result = [*result_row(recent), {"field": "@timestamp", "value": "2026-11-30 18:00:00.123"}]
        records = parse_records([recent_result, result_row(older), result_row([]),
                                 result_row({"software_name": "other"}),
                                 [{"field": "@message", "value": "plain text"}]])
        self.assertEqual([row["page"] for row in records], ["/search", "/view"])
        self.assertEqual(records[0]["log_stream"], "ecs/portal/task")
        self.assertEqual(records[0]["cloudwatch_timestamp"], "2026-11-30T18:00:00.123000+00:00")
        self.assertEqual(records[1]["cloudwatch_timestamp"], older["timestamp"])

    def test_async_query(self):
        """Return complete results after polling rather than showing partial rows."""
        logs = CloudWatchLogs("prod")
        event = {"software_name": "zombie", "message": "Page opened"}
        logs.aws = Mock(side_effect=[
            {"queryId": "query-1"}, {"status": "Running"},
            {"status": "Complete", "results": [result_row(event)], "statistics": {"recordsMatched": 1.0}},
        ])
        with patch("access_logs.time.sleep"):
            result = logs.run_query(1795910400, 1796515200, "accesses", False, 200)
        self.assertEqual(result["events"][0]["message"], "Page opened")
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["query_id"], "query-1")

    def test_failed_query(self):
        """Expose an AWS query failure instead of presenting an empty success."""
        logs = CloudWatchLogs("prod")
        logs.aws = Mock(side_effect=[{"queryId": "query-1"}, {"status": "Failed"}])
        with self.assertRaisesRegex(RuntimeError, "Failed"):
            logs.run_query(1795910400, 1796515200, "all", True, 200)

    def test_analytics_are_not_limited_to_recent_table(self):
        """Retain window page opens for stats independently of the 200-row activity table."""
        logs = CloudWatchLogs("prod")
        records = [{"timestamp": "2026-11-30T18:00:00Z", "browser_id": "visitor", "page": "/search"}] * 300
        logs.cached_query = Mock(return_value={"events": records, "matched": 300, "truncated": False})
        result = logs.recent_events(1795910400, 1796515200, "accesses", False)
        self.assertEqual(len(result["events"]), 200)
        self.assertEqual(len(result["access_events"]), 300)
        self.assertFalse(result["analytics_truncated"])
        self.assertEqual(logs.cached_query.call_args.args[-1], ANALYTICS_LIMIT)

    def test_all_event_filter_keeps_access_analytics_separate(self):
        """Exclude interactions from visitor counts and flag incomplete analytics datasets."""
        logs = CloudWatchLogs("prod")
        access = {"timestamp": "2026-11-30T18:00:00Z", "browser_id": "visitor", "page": "/search"}
        action = {**access, "message": "Search filters changed"}
        logs.cached_query = Mock(side_effect=[
            {"events": [access] * 3, "matched": 3, "truncated": True},
            {"events": [action], "matched": 1, "truncated": False},
        ])
        with patch("access_logs.ANALYTICS_LIMIT", 3):
            result = logs.recent_events(1795910400, 1796515200, "all", True)
        self.assertEqual(result["events"], [action])
        self.assertEqual(len(result["access_events"]), 3)
        self.assertTrue(result["analytics_truncated"])

    def test_daily_chart_keeps_seven_days_when_table_window_changes(self):
        """Fetch a separate week of page opens for the fixed seven-day histogram."""
        logs = CloudWatchLogs("prod")
        older = {"timestamp": "2026-11-25T18:00:00Z", "browser_id": "visitor", "page": "/view"}
        logs.cached_query = Mock(return_value={"events": [older], "matched": 1, "truncated": False})
        result = logs.recent_events(1795910400, 1796515200, "accesses", False)
        self.assertEqual(result["access_events"], [])
        self.assertEqual(result["weekly_access_events"], [older])
        calls = logs.cached_query.call_args_list
        self.assertEqual(calls[0].args[1] - calls[0].args[0], 9 * 7 * 86400)

    def test_cache_reuses_days_and_refreshes_recent_data(self):
        """Persist full days across instances while refreshing recent days after five minutes."""
        day = 1795910400 // (7 * 86400) * (7 * 86400)
        with tempfile.TemporaryDirectory() as temp, patch("access_logs.CACHE_PATH", Path(temp) / "cache.sqlite"), \
                patch("access_logs.time.time", return_value=day + 2 * 86400 + 10) as clock:
            logs = CloudWatchLogs("prod")
            event = {"timestamp": datetime.fromtimestamp(day + 20, timezone.utc).isoformat()}
            logs.run_query = Mock(return_value={"events": [event], "matched": 1})
            logs.cached_query(day, day + 2 * 86400, "accesses", False, 10000)
            self.assertEqual(logs.run_query.call_count, 1)
            other = CloudWatchLogs("prod")
            other.run_query = Mock(return_value={"events": [event], "matched": 1})
            other.cached_query(day, day + 2 * 86400, "accesses", False, 10000)
            other.run_query.assert_not_called()
            clock.return_value += 301
            other.cached_query(day, day + 2 * 86400, "accesses", False, 10000)
            self.assertEqual(other.run_query.call_count, 1)

    def test_partial_interval_refreshes_after_closing(self):
        """Never treat a previously partial interval as a complete historical cache."""
        day = 1795910400 // (7 * 86400) * (7 * 86400)
        with tempfile.TemporaryDirectory() as temp, patch("access_logs.CACHE_PATH", Path(temp) / "cache.sqlite"), \
                patch("access_logs.time.time", return_value=day + 3 * 86400) as clock:
            logs = CloudWatchLogs("prod")
            logs.run_query = Mock(return_value={"events": [], "matched": 0})
            logs.cached_query(day, day + 7 * 86400, "accesses", False, 10000)
            clock.return_value = day + 9 * 86400
            logs.cached_query(day, day + 7 * 86400, "accesses", False, 10000)
            self.assertEqual(logs.run_query.call_count, 2)
            logs.cached_query(day, day + 7 * 86400, "accesses", False, 10000)
            self.assertEqual(logs.run_query.call_count, 2)

    def test_production_identity(self):
        """Prevent accidental use of another account under the production label."""
        logs = CloudWatchLogs("prod")
        logs.aws = Mock(return_value={"Account": ACCOUNT_ID})
        self.assertEqual(logs.identity()["account"], ACCOUNT_ID)
        logs.aws.return_value = {"Account": "225952147762"}
        with self.assertRaisesRegex(RuntimeError, "Expected production account"):
            logs.identity()


class HttpTests(unittest.TestCase):
    """Keep the HTTP interface restricted to local reads and known assets."""

    def request(self, path, host="127.0.0.1:8787"):
        """Dispatch a request without a socket or AWS credentials."""
        handler = DashboardHandler.__new__(DashboardHandler)
        handler.server = SimpleNamespace(server_port=8787, logs=Mock(), identity={"account": ACCOUNT_ID})
        handler.headers = {"Host": host}
        handler.path = path
        handler.respond = Mock()
        handler.do_GET()
        return handler

    def test_localhost_boundary(self):
        """Reject foreign hostnames and filesystem paths without invoking AWS."""
        for path, host, status in [("/api/config", "example.com:8787", 403),
                                   ("/../../.aws/credentials", "127.0.0.1:8787", 404),
                                   ("/api/events?hours=999", "127.0.0.1:8787", 400)]:
            with self.subTest(path=path, host=host):
                handler = self.request(path, host)
                self.assertEqual(handler.respond.call_args.args[0], status)
                handler.server.logs.recent_events.assert_not_called()

    def test_events_request(self):
        """Pass only validated filter values to the CloudWatch client."""
        handler = self.request("/api/events?start=1795910400&end=1796515200&kind=all&bots=1", "localhost:8787")
        handler.server.logs.recent_events.assert_called_once_with(1795910400, 1796515200, "all", True)
        self.assertEqual(handler.respond.call_args.args[0], 200)


if __name__ == "__main__":
    unittest.main()
