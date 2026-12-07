"""
sync_worker.py

Ships finished Parquet files from a trackside node to S3, whenever the
uplink allows. Runs next to the ingest and query services and shares their
data folder, but never blocks them: if S3 is unreachable, ingest keeps
writing locally and this worker just builds up a backlog to send later.

How it decides what to send:
  - Only "*.parquet" files are candidates. Ingest writes "<name>.parquet.tmp"
    and renames it when complete, so a half-written file is never uploaded.
  - After a successful upload it creates "<name>.parquet.synced" next to the
    file. A file with that marker is done. The query service's
    "*.parquet" glob doesn't match the marker, so queries are unaffected.
  - Files are uploaded oldest first (names are ingest's nanosecond
    timestamps), so the cloud copy fills in in time order after an outage.

Why re-uploading is safe: a Parquet file never changes after the rename,
and its S3 key is derived from its name. If the worker dies between the
upload and writing the marker, the next pass uploads the identical bytes to
the identical key, which changes nothing. So no "does it already exist?"
check (and no extra S3 read permission) is needed.

S3 layout (Hive-style partitions, so DuckDB/dbt can filter by folder):
    s3://<bucket>/circuit=<circuit>/session=<session>/channel=<channel>/<file>.parquet

Credentials come from boto3's default chain: on AWS, the node's IAM role
(via the instance metadata service); locally, AWS_* environment variables
pointing at MinIO. No keys are ever baked into the image or the chart.

Prometheus metrics (backlog, uploads, failures, time of last upload) are
served on --metrics-port (default 9103), reachable only inside the cluster.
During an uplink outage the backlog gauge rises, then drains on recovery.

Usage:
    python sync_worker.py --data-dir /data --session-id 2024-monza-R \
        --circuit monza --bucket my-bucket [--interval 30] [--endpoint-url http://minio:9000]
"""

import argparse
import logging
import re
import signal
import threading
import time
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from prometheus_client import Counter, Gauge, Histogram, start_http_server

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("sync")

MARKER_SUFFIX = ".synced"
MAX_BACKOFF_SECONDS = 300

# --- Prometheus metrics ---------------------------------------------------
BACKLOG = Gauge("garage_sync_backlog_files",
                "Finished Parquet files not yet uploaded.")
UPLOADED_FILES = Counter("garage_sync_uploaded_files_total",
                         "Files uploaded to S3.")
UPLOADED_BYTES = Counter("garage_sync_uploaded_bytes_total",
                         "Bytes uploaded to S3.")
UPLOAD_SECONDS = Histogram("garage_sync_upload_duration_seconds",
                           "Time for one successful file upload.",
                           buckets=(0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30))
FAILURES = Counter("garage_sync_upload_failures_total",
                   "Passes that stopped on a failed upload.")
CONSECUTIVE_FAILURES = Gauge("garage_sync_consecutive_failures",
                             "Failed passes in a row; 0 when healthy.")
LAST_UPLOAD = Gauge("garage_sync_last_upload_timestamp_seconds",
                    "Unix time of the last successful upload (0 = none yet).")

# Circuit/session/channel become parts of an S3 key; keep them to a safe
# character set (the same one Terraform and the ingest allowlist use).
SAFE_NAME = re.compile(r"^[A-Za-z0-9._-]+$")


def pending_files(session_dir: Path) -> list[Path]:
    """Finished Parquet files in every channel folder that have no marker
    yet, oldest first."""
    if not session_dir.is_dir():
        return []
    files = [
        p for p in session_dir.glob("*/*.parquet")
        if not p.with_name(p.name + MARKER_SUFFIX).exists()
    ]
    return sorted(files, key=lambda p: p.name)


def s3_key(circuit: str, session_id: str, path: Path) -> str:
    channel = path.parent.name
    return f"circuit={circuit}/session={session_id}/channel={channel}/{path.name}"


def sync_pass(s3, bucket: str, circuit: str, session_id: str,
              session_dir: Path, stop: threading.Event) -> tuple[int, int]:
    """Upload every pending file. Returns (uploaded, still_pending).

    Raises on the first upload failure: if one upload fails, the uplink is
    most likely down, so hammering it with the rest of the backlog is
    pointless. The caller backs off and the next pass resumes from the same
    oldest file."""
    files = pending_files(session_dir)
    BACKLOG.set(len(files))
    uploaded = 0
    for path in files:
        if stop.is_set():
            break
        if not SAFE_NAME.match(path.parent.name):
            log.warning("skipping %s: unexpected channel folder name", path)
            continue
        key = s3_key(circuit, session_id, path)
        start = time.perf_counter()
        s3.upload_file(str(path), bucket, key)
        UPLOAD_SECONDS.observe(time.perf_counter() - start)
        # Marker only after S3 confirmed the upload. A crash between the
        # two lines means one harmless re-upload next pass.
        path.with_name(path.name + MARKER_SUFFIX).touch()
        uploaded += 1
        UPLOADED_FILES.inc()
        UPLOADED_BYTES.inc(path.stat().st_size)
        LAST_UPLOAD.set_to_current_time()
        BACKLOG.dec()
        log.info("uploaded s3://%s/%s", bucket, key)
    return uploaded, len(files) - uploaded


def main():
    parser = argparse.ArgumentParser(description="Sync finished Parquet files to S3.")
    parser.add_argument("--data-dir", default="/data")
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--circuit", required=True, help="e.g. monza; first part of every S3 key")
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--interval", type=float, default=30.0,
                        help="Seconds between passes when healthy (default 30).")
    parser.add_argument("--region", default=None, help="AWS region (default: boto3's own lookup).")
    parser.add_argument("--endpoint-url", default=None,
                        help="S3-compatible endpoint for local testing, e.g. http://minio:9000.")
    parser.add_argument("--metrics-port", type=int, default=9103,
                        help="Port for Prometheus /metrics (0 disables).")
    args = parser.parse_args()

    for name, value in (("circuit", args.circuit), ("session-id", args.session_id)):
        if not SAFE_NAME.match(value):
            parser.error(f"--{name} may only contain letters, digits, '.', '_' and '-'")

    # Short timeouts and few retries per call: on a dead uplink we want to
    # fail fast and fall into our own backoff, not sit in botocore's.
    s3 = boto3.client(
        "s3",
        region_name=args.region,
        endpoint_url=args.endpoint_url,
        config=Config(connect_timeout=5, read_timeout=30,
                      retries={"max_attempts": 3, "mode": "standard"}),
    )

    # SIGTERM (Kubernetes stopping the pod) finishes the current file, then
    # exits; the marker logic means nothing is lost or half-recorded.
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    if args.metrics_port:
        start_http_server(args.metrics_port)
        log.info("sync: metrics on :%d/metrics", args.metrics_port)

    session_dir = Path(args.data_dir) / args.session_id
    log.info("sync: watching %s -> s3://%s/circuit=%s/session=%s/ every %ss",
             session_dir, args.bucket, args.circuit, args.session_id, args.interval)

    failures = 0
    while not stop.is_set():
        try:
            uploaded, pending = sync_pass(s3, args.bucket, args.circuit,
                                          args.session_id, session_dir, stop)
            if uploaded or pending:
                log.info("pass done: uploaded=%d pending=%d", uploaded, pending)
            failures = 0
            CONSECUTIVE_FAILURES.set(0)
            wait = args.interval
        except (BotoCoreError, ClientError, OSError) as e:
            # Exponential backoff: 30s, 60s, 120s, ... capped at 5 min, so a
            # long outage doesn't spin, and a short one recovers quickly.
            failures += 1
            FAILURES.inc()
            CONSECUTIVE_FAILURES.set(failures)
            wait = min(args.interval * 2 ** failures, MAX_BACKOFF_SECONDS)
            backlog = len(pending_files(session_dir))
            BACKLOG.set(backlog)
            log.warning("upload failed (%s); backlog=%d files; retrying in %.0fs",
                        e, backlog, wait)
        stop.wait(wait)

    log.info("sync: stopped")


if __name__ == "__main__":
    main()
