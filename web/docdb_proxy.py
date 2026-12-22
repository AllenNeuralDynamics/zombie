#!/usr/bin/env python3
"""
docdb_proxy.py — Local HTTP proxy for server-side data services.

Listens on :3001 and exposes:
  POST /metadata/search          {"filter": {...}, "limit": N, "projection": {...}}
  POST /v1/metadata/search       (DocDB v1 variant)
  GET  /metadata-service/<path>  allow-listed internal metadata-service proxy
  GET  /s3-list                  public S3 image listing with bucket allow-list
  POST /log-server/camstim-completed
  POST /telemetry                approved browser usage events

DocDB requests use aind_data_access_api. Metadata-service, S3, and log-server
requests run server-side where the required network resources are accessible.

Usage:
  python web/docdb_proxy.py    (or via `npm run docdb`)
"""

import html
import json
import logging
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
from pathlib import Path

from aind_data_access_api.document_db import MetadataDbClient

# pymysql is only needed by the /log-server endpoint. Import it lazily there so
# a missing optional dependency can't crash the whole proxy at startup (which
# would 502 every endpoint, including DocDB and S3 listing).

PORT = 3001
HOST = "127.0.0.1"

LOG_SERVER_HOST = "eng-logtools"
LOG_SERVER_PORT = 3306
LOG_SERVER_DATABASE = "mpe"
LOG_SERVER_ALLOWED_TABLES = {"last_2week", "last_2month", "last_year", "log_server"}
LOG_SERVER_CONNECT_TIMEOUT = 10
LOG_SERVER_READ_TIMEOUT = 60

METADATA_SERVICE_TIMEOUT = 120
METADATA_SERVICE_BASE = "https://aind-metadata-service"
_METADATA_SERVICE_V1_ENDPOINTS = {"subject", "procedures", "funding"}
_METADATA_SERVICE_V2_ENDPOINTS = _METADATA_SERVICE_V1_ENDPOINTS | {"investigators"}
# The internal service currently presents a certificate that is not trusted by
# the container. The upstream host and path are fixed/allow-listed below.
_METADATA_SERVICE_SSL = ssl.create_default_context()
_METADATA_SERVICE_SSL.check_hostname = False
_METADATA_SERVICE_SSL.verify_mode = ssl.CERT_NONE

logging.basicConfig(level=logging.INFO, format="[docdb-proxy] %(message)s")
log = logging.getLogger(__name__)

telemetry_log = logging.getLogger("zombie.telemetry")
telemetry_log.setLevel(logging.INFO)
telemetry_log.propagate = False
telemetry_handler = logging.StreamHandler(sys.stdout)
telemetry_handler.setFormatter(logging.Formatter("%(message)s"))
telemetry_log.addHandler(telemetry_handler)

_telemetry_pages_file = Path(__file__).parent / "dist" / "telemetry-pages.json"
TELEMETRY_PAGES = frozenset(json.loads(
    os.environ.get("ZOMBIE_TELEMETRY_PAGES")
    or (_telemetry_pages_file.read_text() if _telemetry_pages_file.exists() else "[]")
))
TELEMETRY_MAX_BYTES = 8192
_BROWSER_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
_BOT_USER_AGENT_RE = re.compile(
    r"\b(?:HeadlessChrome|Googlebot|bingbot|DuckDuckBot|Baiduspider|YandexBot|Applebot|"
    r"GPTBot|ClaudeBot|curl|wget|python-requests|Python-urllib|httpx)\b", re.I,
)


def _telemetry_bot_fields(body, user_agent):
    """Tag disclosed automation and recognized bot clients without storing user agents."""
    webdriver = body.get("webdriver", False)
    if type(webdriver) is not bool:
        raise ValueError("Invalid automation flag")
    signals = []
    if webdriver:
        signals.append("webdriver")
    if _BOT_USER_AGENT_RE.search(user_agent[:1024]):
        signals.append("known_bot_user_agent")
    return {"bot_suspected": bool(signals), "bot_signals": signals}


def _telemetry_search_fields(body):
    """Accept search counts and field names without accepting query contents."""
    filter_fields = body.get("filter_fields")
    result_count = body.get("result_count")
    if (
        not isinstance(filter_fields, list) or len(filter_fields) > 40
        or any(not isinstance(key, str) or not re.fullmatch(r"[a-z_]{1,80}", key) for key in filter_fields)
        or type(result_count) is not int or result_count < 0
        or type(body.get("query_builder")) is not bool
    ):
        raise ValueError("Invalid search fields")
    return {key: body[key] for key in ("filter_fields", "result_count", "query_builder")}


def _telemetry_selection_fields(body):
    """Accept bounded identifiers for the combined view's current selection."""
    fields = {}
    for key in ("project_name", "subject_id", "asset_name"):
        value = body.get(key, "")
        if not isinstance(value, str) or len(value) > 512:
            raise ValueError("Invalid selection")
        if value:
            fields[key] = value
    return fields


def _telemetry_record(body, user_agent=""):
    """Validate an approved browser event and attach server-owned log fields."""
    if not isinstance(body, dict):
        raise ValueError("Invalid event")
    page = body.get("page")
    browser_id = body.get("browser_id")
    message = body.get("message")
    if not isinstance(page, str) or page not in TELEMETRY_PAGES:
        raise ValueError("Invalid page")
    if not isinstance(browser_id, str) or not _BROWSER_ID_RE.fullmatch(browser_id):
        raise ValueError("Invalid browser identifier")

    fields = {}
    if message == "Search filters changed" and page == "/search":
        fields = _telemetry_search_fields(body)
    elif message == "View selection changed" and page == "/view":
        fields = _telemetry_selection_fields(body)
    elif message != "Page opened":
        raise ValueError("Invalid message")

    allowed = {"page", "browser_id", "message", "webdriver"} | set(fields)
    if message == "View selection changed":
        allowed |= {"project_name", "subject_id", "asset_name"}
    if body.keys() - allowed:
        raise ValueError("Unexpected fields")
    return {
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "level": "INFO",
        "message": message,
        "software_name": "zombie",
        "page": page,
        "browser_id": browser_id,
        **fields,
        **_telemetry_bot_fields(body, user_agent),
    }


client_v2 = MetadataDbClient(host="api.allenneuraldynamics.org", version="v2")
client_v1 = MetadataDbClient(host="api.allenneuraldynamics.org", version="v1")

# The analysis-framework dashboard queries the DocDB `analysis` database
# directly from the browser (that API is public + CORS-enabled), so no proxy
# endpoint is needed for it. The proxy only handles S3 object listing below,
# because those buckets have no CORS policy.

# Public S3 buckets the /s3-list endpoint is allowed to enumerate. Restricting
# to a known set avoids turning the proxy into an open S3 listing relay.
S3_LIST_ALLOWED_BUCKETS = {
    "aind-dynamic-foraging-analysis-prod-o5171v",
    "aind-analysis-prod-o5171v",
}
S3_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")
S3_LIST_TIMEOUT = 30

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Keys we expect in a camstim 'Action, Completed' message. The agent emits
# them in varying orders, so we split on lookahead boundaries instead of
# assuming a fixed sequence.
_CAMSTIM_KNOWN_KEYS = (
    "MID", "UID", "Action", "Resource_ID", "Descriptive_name", "Mode",
    "Checksum", "Json_checksum", "Duration_min", "Return_code",
    "Long_frames", "Extra-long_frames", "Wheel_rotations",
)


def _parse_camstim_message(msg: str) -> dict:
    """Parse comma-delimited camstim fields without assuming their order."""
    if not msg:
        return {}
    msg = html.unescape(msg)
    key_alt = "|".join(re.escape(k) for k in _CAMSTIM_KNOWN_KEYS)
    pattern = re.compile(rf",\s*(?={key_alt})\s*")
    parts = pattern.split(", " + msg)
    out: dict[str, str] = {}
    for chunk in parts:
        chunk = chunk.strip().strip(",").strip()
        if not chunk:
            continue
        idx = chunk.find(",")
        if idx == -1:
            continue
        key = chunk[:idx].strip()
        val = chunk[idx + 1:].strip().rstrip(",").strip()
        if key:
            out[key] = val
    return out


def _client_address_to_instrument(addr: str) -> str:
    """Extract the instrument name preceding a client address separator."""
    if not addr:
        return ""
    return addr.split(" / ", 1)[0].strip()


def _metadata_service_url(subpath: str) -> str | None:
    """Return a canonical allow-listed upstream URL, or None for an unsafe path."""
    parsed = urllib.parse.urlsplit(subpath)
    if parsed.query or parsed.fragment:
        return None

    raw_segments = [segment for segment in parsed.path.split("/") if segment]
    segments = [urllib.parse.unquote(segment) for segment in raw_segments]
    is_v1 = len(segments) == 2 and segments[0] in _METADATA_SERVICE_V1_ENDPOINTS
    is_v2 = (
        len(segments) == 4
        and segments[:2] == ["api", "v2"]
        and segments[2] in _METADATA_SERVICE_V2_ENDPOINTS
    )
    identifier = segments[-1] if segments else ""
    identifier_parts = identifier.split("/")
    invalid_identifier = (
        not identifier
        or any(part in {"", ".", ".."} for part in identifier_parts)
        or any(character in identifier for character in ("\\", "\0"))
    )
    if not (is_v1 or is_v2) or invalid_identifier:
        return None

    canonical_path = "/".join(urllib.parse.quote(segment, safe="") for segment in segments)
    return f"{METADATA_SERVICE_BASE}/{canonical_path}"


# Legacy alias used by existing code paths
client = client_v2


def _camstim_rows(raw_rows):
    """Format completed log rows that contain both mouse and session identifiers."""
    out = []
    for r in raw_rows:
        parsed = _parse_camstim_message(r.get("message") or "")
        if parsed.get("Action") != "Completed":
            continue
        mid = (parsed.get("MID") or "").strip()
        uid = (parsed.get("UID") or "").strip()
        if not mid or mid.lower() == "none" or not uid or uid.lower() == "none":
            continue
        out.append({
            "datetime": r["datetime"].isoformat() if r.get("datetime") else None,
            "client_address": r.get("client_address") or "",
            "instrument_id": _client_address_to_instrument(r.get("client_address") or ""),
            "version": r.get("version") or "",
            "fields": parsed,
            "raw_message": r.get("message") or "",
        })
    return out


def _camstim_validation_error(user, password, table, start_date, end_date):
    """Return a validation error for unsupported log-server query parameters."""
    if not user or not password:
        return "Missing credentials"
    if table not in LOG_SERVER_ALLOWED_TABLES:
        return f"Invalid table: {table}"
    if not _DATE_RE.match(start_date) or not _DATE_RE.match(end_date):
        return "Invalid date range (expected YYYY-MM-DD)"
    return None


class DocDbProxyHandler(BaseHTTPRequestHandler):
    """Serve DocDB searches, metadata lookups, S3 listings, and log queries."""
    def do_GET(self):
        """Dispatch supported metadata and S3 GET routes."""
        if self.path.startswith("/metadata-service/"):
            self._handle_metadata_service(self.path[len("/metadata-service/"):])
        elif self.path.startswith("/s3-list"):
            self._handle_s3_list()
        else:
            self._respond(404, {"error": "Not found"})

    def do_POST(self):
        """Dispatch supported DocDB, log-server, and telemetry POST routes."""
        if self.path == "/v1/metadata/search":
            self._handle_search(client_v1)
        elif self.path == "/metadata/search":
            self._handle_search(client_v2)
        elif self.path == "/log-server/camstim-completed":
            self._handle_camstim_completed()
        elif self.path == "/telemetry":
            self._handle_telemetry()
        else:
            self._respond(404, {"error": "Not found"})

    def _handle_telemetry(self):
        """Write one bounded, validated JSON event to container stdout."""
        try:
            length = int(self.headers.get("Content-Length", 0))
            if length <= 0 or length > TELEMETRY_MAX_BYTES:
                self._respond(413, {"error": "Invalid event size"})
                return
            record = _telemetry_record(
                json.loads(self.rfile.read(length)), self.headers.get("User-Agent", ""),
            )
        except (ValueError, UnicodeDecodeError):
            self._respond(400, {"error": "Invalid tracking event"})
            return
        telemetry_log.info(json.dumps(record, separators=(",", ":")))
        self._respond(200, {"ok": True})

    def _handle_camstim_completed(self):
        """Validate a log query and return completed camstim sessions."""
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length) if length else b"{}")
        except Exception as e:
            self._respond(400, {"error": f"Invalid JSON: {e}"})
            return

        user = (body.get("user") or "").strip()
        password = body.get("password") or ""
        table = (body.get("table") or "last_year").strip()
        start_date = (body.get("startDate") or "").strip()
        end_date = (body.get("endDate") or "").strip()

        validation_error = _camstim_validation_error(user, password, table, start_date, end_date)
        if validation_error:
            self._respond(400, {"error": validation_error})
            return

        conn = self._connect_log_server(user, password)
        if conn is None:
            return

        try:
            with conn:
                with conn.cursor() as cur:
                    sql = (
                        f"SELECT datetime, client_address, version, message "
                        f"FROM {table} "
                        "WHERE logname='camstim' AND level='INFO' "
                        "AND message LIKE %s "
                        "AND datetime >= %s AND datetime < %s "
                        "ORDER BY datetime DESC"
                    )
                    cur.execute(sql, ("%Action, Completed%", start_date, end_date))
                    raw_rows = cur.fetchall()
        except Exception as e:
            log.error("Log server query failed: %s", e)
            self._respond(502, {"error": f"Log server query failed: {e}"})
            return

        out = _camstim_rows(raw_rows)

        self._respond(200, {"rows": out, "count": len(out), "table": table})

    def _connect_log_server(self, user, password):
        """Connect to the log server or respond with the applicable connection error."""
        try:
            import pymysql
            import pymysql.cursors
        except ImportError:
            self._respond(501, {"error": "Log server support unavailable (pymysql not installed)"})
            return

        try:
            return pymysql.connect(
                host=LOG_SERVER_HOST,
                port=LOG_SERVER_PORT,
                user=user,
                password=password,
                database=LOG_SERVER_DATABASE,
                connect_timeout=LOG_SERVER_CONNECT_TIMEOUT,
                read_timeout=LOG_SERVER_READ_TIMEOUT,
                cursorclass=pymysql.cursors.DictCursor,
            )
        except pymysql.err.OperationalError as e:
            code = e.args[0] if e.args else None
            if code in (1045, 1044, 1698):
                self._respond(401, {"error": "Authentication failed"})
                return
            log.error("Log server connect failed: %s", e)
            self._respond(502, {"error": f"Log server connect failed: {e}"})
            return
        except Exception as e:
            log.error("Log server connect failed: %s", e)
            self._respond(502, {"error": f"Log server connect failed: {e}"})
            return

    def _handle_search(self, db_client):
        """Forward a search filter, limit, and projection to the selected DocDB client."""
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length) if length else b"{}")
        except Exception as e:
            self._respond(400, {"error": f"Invalid JSON: {e}"})
            return

        filter_query = body.get("filter", {})
        limit = body.get("limit", 1000)
        projection = body.get("projection") or None

        try:
            kwargs = dict(filter_query=filter_query, limit=limit)
            if projection:
                kwargs["projection"] = projection
            records = db_client.retrieve_docdb_records(**kwargs)
            self._respond(200, records)
        except Exception as e:
            log.error("DocDB query failed: %s", e)
            self._respond(500, {"error": str(e)})

    def _handle_metadata_service(self, subpath):
        """Proxy one allow-listed metadata-service lookup through the container."""
        url = _metadata_service_url(subpath)
        if url is None:
            self._respond(400, {"error": "Metadata-service path is not allowed"})
            return

        request = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(
                request,
                context=_METADATA_SERVICE_SSL,
                timeout=METADATA_SERVICE_TIMEOUT,
            ) as response:
                self._respond_upstream(
                    response.status,
                    response.read(),
                    response.headers.get("Content-Type", "application/json"),
                )
        except urllib.error.HTTPError as error:
            self._respond_upstream(
                error.code,
                error.read() or b"",
                error.headers.get("Content-Type", "application/json")
                if error.headers
                else "application/json",
            )
        except Exception as error:
            log.error("metadata-service request failed: %s", error)
            self._respond(502, {"error": "Metadata-service request failed"})

    def _respond_upstream(self, status, body, content_type):
        """Forward an upstream response body with its status and content type."""
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle_s3_list(self):
        """List image objects under a public S3 prefix.

        Query params: ?loc=s3://bucket/prefix   (or ?bucket=..&prefix=..)
        Responds with {"images": [{"key": str, "url": str, "name": str}, ...]}.
        Only buckets in S3_LIST_ALLOWED_BUCKETS are permitted.
        """
        query = urllib.parse.urlparse(self.path).query
        params = urllib.parse.parse_qs(query)
        loc = (params.get("loc", [""])[0]).strip()
        bucket = (params.get("bucket", [""])[0]).strip()
        prefix = (params.get("prefix", [""])[0]).strip()

        if loc:
            if loc.startswith("s3://"):
                loc = loc[len("s3://"):]
            parts = loc.split("/", 1)
            bucket = parts[0]
            prefix = parts[1] if len(parts) > 1 else ""

        if bucket not in S3_LIST_ALLOWED_BUCKETS:
            self._respond(400, {"error": f"Bucket not allowed: {bucket}"})
            return

        if prefix and not prefix.endswith("/"):
            prefix += "/"

        try:
            images = self._s3_list_images(bucket, prefix)
        except Exception as e:
            log.error("S3 list failed (%s/%s): %s", bucket, prefix, e)
            self._respond(502, {"error": f"S3 list failed: {e}"})
            return

        self._respond(200, {"images": images})

    @staticmethod
    def _s3_list_images(bucket: str, prefix: str) -> list:
        """Enumerate image objects under a bucket/prefix via the public S3 REST API."""
        ns = "{http://s3.amazonaws.com/doc/2006-03-01/}"
        base = f"https://{bucket}.s3.amazonaws.com/"
        images: list[dict] = []
        token = None

        while True:
            qs = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
            if token:
                qs["continuation-token"] = token
            url = base + "?" + urllib.parse.urlencode(qs)
            with urllib.request.urlopen(url, timeout=S3_LIST_TIMEOUT) as resp:
                root = ET.fromstring(resp.read())

            for contents in root.findall(f"{ns}Contents"):
                key_el = contents.find(f"{ns}Key")
                if key_el is None or not key_el.text:
                    continue
                key = key_el.text
                if key.lower().endswith(S3_IMAGE_EXTENSIONS):
                    images.append({
                        "key": key,
                        "url": base + urllib.parse.quote(key),
                        "name": key.rsplit("/", 1)[-1],
                    })

            truncated = root.find(f"{ns}IsTruncated")
            if truncated is not None and truncated.text == "true":
                next_token = root.find(f"{ns}NextContinuationToken")
                token = next_token.text if next_token is not None else None
                if not token:
                    break
            else:
                break

        images.sort(key=lambda item: item["key"])
        return images

    def _respond(self, status, data):
        """Write a JSON response with its status and content length."""
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        """Send HTTP request messages to the proxy logger."""
        if self.path == "/telemetry":
            return
        log.info(fmt, *args)


if __name__ == "__main__":
    ThreadingHTTPServer.allow_reuse_address = True
    ThreadingHTTPServer.daemon_threads = True
    server = ThreadingHTTPServer((HOST, PORT), DocDbProxyHandler)
    log.info("Listening on %s:%d", HOST, PORT)
    server.serve_forever()
