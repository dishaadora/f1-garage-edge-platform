"""
query_api.py

A small, long-running HTTP service that lets a client POST SQL and get
JSON back, querying the same Parquet files the ingest service writes.
This replaces query_session.py's one-shot CLI for the containerized
deployment (Stage 2+): instead of starting a new process per query, the
service stays up, matching how the Go ingest service runs, and matching
how Kubernetes expects to manage a long-lived pod rather than a
run-once script.

Deliberately built on Python's standard library http.server rather
than a framework (Flask/FastAPI) -- this keeps the Docker image's
dependency list to exactly what was already needed (duckdb, pandas),
nothing more, for a two-endpoint service that doesn't need routing,
middleware, or templating.

Endpoints:
    GET  /health                 -> {"status": "ok"}
    POST /query  {"sql": "..."}  -> {"columns": [...], "rows": [[...], ...]}
                                    (503 until the session has Parquet data)

Prometheus metrics are served on a separate port (--metrics-port, default
9102) that only Prometheus inside the cluster can reach; the query port
itself is a NodePort reachable from outside.

Usage:
    python query_api.py --session-id 2024-monza-R --data-dir ./data --port 8000
"""

import argparse
import datetime
import decimal
import json
import logging
import math
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import duckdb
from prometheus_client import Counter, Gauge, Histogram, start_http_server

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("query_api")

# --- Prometheus metrics ---------------------------------------------------
# endpoint is one of a fixed set ("query", "health", "other"), never the raw
# path: every distinct label value is a new time series, so a scanner
# requesting random URLs must not be able to create unlimited series.
REQUESTS = Counter("garage_query_requests_total",
                   "HTTP requests, by endpoint and status code.",
                   ["endpoint", "status"])
QUERY_SECONDS = Histogram("garage_query_duration_seconds",
                          "Time to answer POST /query, including errors.",
                          buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5,
                                   1, 2.5, 5, 10, 30))
ROWS_RETURNED = Counter("garage_query_rows_returned_total",
                        "Rows returned by successful queries.")
VIEW_READY = Gauge("garage_query_view_ready",
                   "1 once the channel's SQL view exists (its first Parquet file appeared).",
                   ["channel"])


def endpoint_label(path: str) -> str:
    return {"/query": "query", "/health": "health"}.get(path, "other")


def to_json_value(value):
    """Convert one DuckDB result value into something json.dumps accepts.

    DuckDB returns plain Python types for most columns, but SQL can also
    produce lists (list()/array_agg), structs, maps, dates, timestamps,
    intervals, decimals and UUIDs, none of which json.dumps handles. NaN
    and infinity floats are also not valid JSON, so they become null."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, decimal.Decimal):
        return float(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, datetime.timedelta):
        return value.total_seconds()
    if isinstance(value, (list, tuple)):
        return [to_json_value(v) for v in value]
    if isinstance(value, dict):
        return {str(k): to_json_value(v) for k, v in value.items()}
    if isinstance(value, (bytes, bytearray)):
        return value.hex()
    if isinstance(value, uuid.UUID):
        return str(value)
    return str(value)  # last resort: never fail the whole response on one cell


# Channels exposed as SQL views. Each has its own schema and folder:
# car_data = telemetry samples, laps = one row per completed lap (lap and
# sector times, tyre compound/age, stint, pit timing).
CHANNELS = ("car_data", "laps")


def create_view(con: duckdb.DuckDBPyConnection, channel: str,
                session_id: str, data_dir: str) -> None:
    """Same view-per-channel logic as query-session.py's CLI version --
    channels have different schemas, so each gets its own view over its
    own glob pattern.

    Raises duckdb.Error if that channel has no Parquet yet: DuckDB reads a
    file's schema when the view is created."""
    con.execute(f"""
        CREATE VIEW {channel} AS
        SELECT * FROM read_parquet('{data_dir}/{session_id}/{channel}/*.parquet')
    """)


class QueryHandler(BaseHTTPRequestHandler):
    # Set by main() before the server starts -- shared across all
    # requests. One DuckDB connection is NOT safe to query from several
    # threads at once (results get mixed up), so each request runs on
    # its own cursor() over this same database.
    #
    # NOTE: deliberately NOT named "connection" -- BaseHTTPRequestHandler's
    # own parent class (socketserver.BaseRequestHandler) already uses
    # self.connection internally for the client's raw socket, and
    # overwrites it per-request. Naming this the same thing silently
    # shadows the DuckDB connection with a socket object; found this
    # by actually testing the running server, not by inspection.
    db_connection: duckdb.DuckDBPyConnection = None
    session_id: str = ""
    data_dir: str = ""

    # A fresh node has no Parquet until the first ingest flush, so views
    # are created by queries that find data, not at startup (which
    # crash-looped the pod). Each channel's view is created separately as
    # soon as its first file exists: car_data can be queryable before the
    # first lap has finished. The lock stops two simultaneous queries from
    # both creating the same view.
    views_created: set = set()
    views_lock = threading.Lock()

    def _ensure_views(self) -> bool:
        """Create any view whose data has appeared. True if at least one
        view exists (so the query can run)."""
        cls = type(self)
        with cls.views_lock:
            for channel in CHANNELS:
                if channel in cls.views_created:
                    continue
                try:
                    create_view(cls.db_connection, channel, cls.session_id, cls.data_dir)
                except duckdb.Error as e:
                    # No files for this channel yet, or the first file is
                    # still being written. Both clear up by themselves, so
                    # retry on the next query.
                    log.debug("%s not ready: %s", channel, e)
                    continue
                cls.views_created.add(channel)
                VIEW_READY.labels(channel).set(1)
                log.info("view %s created", channel)
            if not cls.views_created:
                log.warning("data not ready: no Parquet files for any channel yet")
            return bool(cls.views_created)

    def _send_json(self, status: int, payload: dict):
        # allow_nan=False: emit strictly valid JSON (to_json_value has
        # already turned NaN/inf into null).
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
        REQUESTS.labels(endpoint_label(self.path), str(status)).inc()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send_json(200, {"status": "ok"})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/query":
            self._send_json(404, {"error": "not found"})
            return
        start = time.perf_counter()
        try:
            self._handle_query()
        finally:
            QUERY_SECONDS.observe(time.perf_counter() - start)

    def _handle_query(self):

        length = int(self.headers.get("Content-Length", 0))
        try:
            body = json.loads(self.rfile.read(length))
            sql = body["sql"]
        except (json.JSONDecodeError, KeyError) as e:
            self._send_json(400, {"error": f"expected JSON body with a 'sql' field: {e}"})
            return

        if not self._ensure_views():
            # 503 (try again later), not 400: the request itself is fine.
            self._send_json(503, {"error": "no readable data for this session yet, try again shortly"})
            return

        try:
            # fetchall() (not fetchdf()): plain Python values per cell. A
            # pandas DataFrame turns NULLs into NaN and lists into numpy
            # arrays, which broke JSON encoding and killed the request
            # with no reply (found on AWS with a list() query).
            cur = self.db_connection.cursor().execute(sql)
            columns = [d[0] for d in cur.description] if cur.description else []
            rows = [[to_json_value(v) for v in row] for row in cur.fetchall()]
        except Exception as e:
            # Fail soft, same principle as the Go ingest service: a bad
            # query (typo, unknown column) shouldn't take the service
            # down for the next request.
            log.warning("query failed: %s", e)
            self._send_json(400, {"error": str(e)})
            return

        ROWS_RETURNED.inc(len(rows))
        self._send_json(200, {
            "columns": columns,
            "rows": rows,
            "row_count": len(rows),
        })

    def log_message(self, fmt, *args):
        # Replace BaseHTTPRequestHandler's default stderr logging with
        # the module's own logger, for consistent log formatting.
        log.info("%s - %s", self.address_string(), fmt % args)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--data-dir", default="./data")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--metrics-port", type=int, default=9102,
                        help="Port for Prometheus /metrics (0 disables).")
    args = parser.parse_args()

    for channel in CHANNELS:
        VIEW_READY.labels(channel).set(0)
    if args.metrics_port:
        start_http_server(args.metrics_port)
        log.info("query_api: metrics on :%d/metrics", args.metrics_port)

    QueryHandler.db_connection = duckdb.connect()
    QueryHandler.session_id = args.session_id
    QueryHandler.data_dir = args.data_dir

    server = ThreadingHTTPServer(("0.0.0.0", args.port), QueryHandler)
    log.info("query_api: listening on :%d, session=%s, data-dir=%s",
              args.port, args.session_id, args.data_dir)
    server.serve_forever()


if __name__ == "__main__":
    main()