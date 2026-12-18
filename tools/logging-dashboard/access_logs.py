#!/usr/bin/env python3
"""Serve a loopback-only viewer for production portal usage logs using AWS CLI credentials."""

import argparse
import json
import os
import sqlite3
import subprocess
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ACCOUNT_ID = "467914378000"
REGION = "us-west-2"
LOG_GROUP = "/ecs/AindDataPortalAppTD"
RESULT_LIMIT = 200
ANALYTICS_LIMIT = 10000
STATIC_ROOT = Path(__file__).parent
CACHE_PATH = STATIC_ROOT / ".cache" / "cloudwatch.sqlite3"
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


def query_options(query):
    """Accept only bounded lookback windows and the dashboard's fixed filters."""
    values = parse_qs(query, keep_blank_values=True)
    if values.keys() - {"start", "end", "kind", "bots"} or any(len(items) != 1 for items in values.values()):
        raise ValueError("Unsupported filters")
    start = int(values.get("start", ["0"])[0])
    end = int(values.get("end", ["0"])[0])
    kind = values.get("kind", ["accesses"])[0]
    bots = values.get("bots", ["0"])[0]
    if (start <= 0 or not 6 * 86400 <= end - start <= 8 * 86400
            or end > time.time() + 8 * 86400 or kind not in ("accesses", "all") or bots not in ("0", "1")):
        raise ValueError("Unsupported filters")
    return start, end, kind, bots == "1"


def insights_query(kind, include_bots, limit=RESULT_LIMIT):
    """Select the newest usage events across all streams without accepting arbitrary SQL."""
    parts = ["fields @timestamp, @message, @logStream", 'filter software_name = "zombie"']
    if kind == "accesses":
        parts.append('filter message = "Page opened"')
    if not include_bots:
        parts.append("filter bot_suspected = 0")
    return " | ".join([*parts, "sort @timestamp desc", f"limit {limit}"])


def build_dashboard():
    """Bundle Observable Plot from the existing web dependencies for the local viewer."""
    try:
        result = subprocess.run(["node", str(STATIC_ROOT / "build.mjs")], capture_output=True, timeout=30)
    except (FileNotFoundError, subprocess.TimeoutExpired) as error:
        raise RuntimeError("Building charts requires Node.js and web/node_modules dependencies.") from error
    if result.returncode:
        raise RuntimeError(result.stderr.decode()[-1000:])
    return result.stdout


def parse_records(results):
    """Decode structured usage records while ignoring unrelated or malformed messages."""
    records = []
    for fields in results:
        row = {field["field"]: field["value"] for field in fields}
        try:
            event = json.loads(row.get("@message", ""))
        except (ValueError, TypeError):
            continue
        if not isinstance(event, dict) or event.get("software_name") != "zombie":
            continue
        timestamp = row.get("@timestamp")
        cloudwatch_time = (
            datetime.fromisoformat(timestamp).replace(tzinfo=timezone.utc).isoformat()
            if timestamp else event.get("timestamp")
        )
        records.append({**event, "cloudwatch_timestamp": cloudwatch_time,
                        "log_stream": row.get("@logStream", "")})
    return records


class CloudWatchLogs:
    """Run read-only CloudWatch queries under one explicit AWS profile and account."""

    def __init__(self, profile):
        """Capture the profile selected before starting the local server."""
        self.profile = profile
        self.cache_lock = threading.Lock()

    def cached_query(self, start, end, kind, include_bots, limit):
        """Reuse complete UTC-week query results, refreshing recent weeks every five minutes."""
        now = int(time.time())
        end = min(end, now)
        records, truncated = [], False
        cache_path = CACHE_PATH
        cache_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self.cache_lock, sqlite3.connect(cache_path) as db:
            os.chmod(cache_path, 0o600)
            db.execute("CREATE TABLE IF NOT EXISTS intervals (day INTEGER, kind TEXT, bots INTEGER, "
                       "fetched INTEGER, payload TEXT, PRIMARY KEY(day, kind, bots))")
            interval = 7 * 86400
            day = start // interval * interval
            while day < end:
                day_end = min(day + interval, now)
                row = db.execute("SELECT fetched, payload FROM intervals WHERE day=? AND kind=? AND bots=?",
                                 (day, kind, int(include_bots))).fetchone()
                valid = row and (row[0] >= day + interval + 86400 or now - row[0] < 300)
                if valid:
                    data = json.loads(row[1])
                else:
                    data = self.run_query(day, day_end, kind, include_bots, ANALYTICS_LIMIT)
                    if len(data["events"]) < ANALYTICS_LIMIT:
                        db.execute("INSERT OR REPLACE INTO intervals VALUES (?, ?, ?, ?, ?)",
                                   (day, kind, int(include_bots), now, json.dumps(data)))
                truncated |= len(data["events"]) >= ANALYTICS_LIMIT
                records.extend(event for event in data["events"] if start <= datetime.fromisoformat(
                    (event.get("cloudwatch_timestamp") or event["timestamp"]).replace("Z", "+00:00")
                ).timestamp() < end)
                day += interval
            db.commit()
        records.sort(key=lambda event: event.get("cloudwatch_timestamp") or event["timestamp"], reverse=True)
        return {"events": records[:limit], "matched": len(records),
                "fetched_at": datetime.now(timezone.utc).isoformat(), "truncated": truncated or len(records) > limit}

    def aws(self, *arguments):
        """Execute AWS CLI without a shell and report credential or API failures."""
        command = ["aws", "--profile", self.profile, "--region", REGION, "--no-cli-pager", *arguments,
                   "--output", "json", "--cli-connect-timeout", "5", "--cli-read-timeout", "15"]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=25, check=False)
        except FileNotFoundError as error:
            raise RuntimeError("AWS CLI is not installed.") from error
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("AWS timed out. Try refreshing.") from error
        if result.returncode:
            raise RuntimeError(result.stderr.strip()[-1000:] or "AWS CLI request failed.")
        return json.loads(result.stdout)

    def identity(self):
        """Verify production identity before serving any logs."""
        account = self.aws("sts", "get-caller-identity")["Account"]
        if account != ACCOUNT_ID:
            raise RuntimeError(f"Expected production account {ACCOUNT_ID}; profile {self.profile} uses {account}.")
        return {"account": account, "profile": self.profile, "region": REGION, "log_group": LOG_GROUP,
                "limit": RESULT_LIMIT}

    def recent_events(self, start, end, kind, include_bots):
        """Return a recent table and a separate page-open dataset for window analytics."""
        weekly = self.cached_query(start - 8 * 7 * 86400, end, "accesses", include_bots, ANALYTICS_LIMIT)
        accesses = {**weekly, "events": [row for row in weekly["events"] if start <= datetime.fromisoformat(
            (row.get("cloudwatch_timestamp") or row["timestamp"]).replace("Z", "+00:00")
        ).timestamp() < end]}
        accesses["matched"] = len(accesses["events"])
        table = accesses if kind == "accesses" else self.cached_query(start, end, kind, include_bots, RESULT_LIMIT)

        def project(rows):
            """Keep only the fields needed by visitor analytics."""
            return [{"timestamp": row.get("cloudwatch_timestamp") or row.get("timestamp"),
                     "browser_id": row.get("browser_id"), "page": row.get("page")} for row in rows]

        return {
            **table, "events": table["events"][:RESULT_LIMIT], "limit": RESULT_LIMIT,
            "access_events": project(accesses["events"]),
            "weekly_access_events": project(weekly["events"]),
            "analytics_truncated": weekly["truncated"],
            "weekly_truncated": weekly["truncated"],
            "analytics_limit": ANALYTICS_LIMIT,
            "window_start": datetime.fromtimestamp(start, timezone.utc).isoformat(),
            "window_end": datetime.fromtimestamp(end, timezone.utc).isoformat(),
        }

    def run_query(self, start, end, kind, include_bots, limit):
        """Wait for a bounded Insights query and return its newest-first results."""
        query = self.aws("logs", "start-query", "--log-group-name", LOG_GROUP,
                         "--start-time", str(start), "--end-time", str(end),
                         "--query-string", insights_query(kind, include_bots, limit))
        query_id = query["queryId"]
        for _ in range(30):
            result = self.aws("logs", "get-query-results", "--query-id", query_id)
            status = result.get("status")
            if status == "Complete":
                return {"events": parse_records(result.get("results", [])), "query_id": query_id,
                        "matched": int(result.get("statistics", {}).get("recordsMatched", 0)),
                        "fetched_at": datetime.now(timezone.utc).isoformat()}
            if status not in ("Scheduled", "Running"):
                raise RuntimeError(f"CloudWatch query ended with status {status}.")
            time.sleep(0.5)
        self.aws("logs", "stop-query", "--query-id", query_id)
        raise RuntimeError("CloudWatch query took too long. Try a shorter time window.")


class DashboardHandler(BaseHTTPRequestHandler):
    """Serve only the viewer assets and the fixed read-only CloudWatch endpoints."""

    def do_GET(self):
        """Reject other hosts and serve JSON or a known static asset."""
        allowed = {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}
        if self.headers.get("Host") not in allowed:
            self.respond(403, {"error": "This dashboard is available only on localhost."})
            return
        parsed = urlsplit(self.path)
        if parsed.path == "/api/config":
            self.respond(200, self.server.identity)
        elif parsed.path == "/api/events":
            self.events(parsed.query)
        elif parsed.path in ASSETS:
            name, content_type = ASSETS[parsed.path]
            body = self.server.app_bundle if name == "app.js" else (STATIC_ROOT / name).read_bytes()
            self.respond(200, body, content_type)
        else:
            self.respond(404, {"error": "Not found"})

    def events(self, query):
        """Validate filters before invoking a CloudWatch query."""
        try:
            options = query_options(query)
        except ValueError as error:
            self.respond(400, {"error": str(error)})
            return
        try:
            self.respond(200, self.server.logs.recent_events(*options))
        except RuntimeError as error:
            self.respond(502, {"error": str(error)})

    def respond(self, status, value, content_type="application/json"):
        """Return uncached content without exposing any CORS access."""
        body = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)


def main():
    """Start the local-only dashboard using existing production AWS authentication."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", default=os.environ.get("AWS_PROFILE", "prod"))
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()
    logs = CloudWatchLogs(args.profile)
    try:
        app_bundle = build_dashboard()
        identity = logs.identity()
    except RuntimeError as error:
        parser.exit(1, f"{error}\nRun switch prod and aws sso login if authentication has expired.\n")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), DashboardHandler)
    server.logs = logs
    server.identity = identity
    server.app_bundle = app_bundle
    print(f"Access logs: http://127.0.0.1:{server.server_port} (production {ACCOUNT_ID})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
