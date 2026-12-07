"""
load_raw.py

Copies Parquet written by a local ingest service into dbt/raw/ using the
same Hive-style layout the sync worker uses in S3:

    raw/circuit=<circuit>/session=<session>/channel=<channel>/<file>.parquet

That way the dbt models read local data and S3 data in exactly the same
way (only the root changes), so you can develop offline and repeatably.

Data that is already in S3 is mirrored instead with the AWS CLI:
    aws s3 sync s3://<bucket> raw/ --profile garage --exclude "*" --include "circuit=*"

Usage (from the dbt/ folder):
    python load_raw.py --from ..\\ingest\\data --circuit monza
"""

import argparse
import re
import shutil
from pathlib import Path

SAFE = re.compile(r"^[A-Za-z0-9._-]+$")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--from", dest="src", required=True,
                        help="ingest --data-dir (contains <session>/<channel>/*.parquet)")
    parser.add_argument("--circuit", required=True, help="circuit name, e.g. monza")
    parser.add_argument("--to", dest="dst", default="raw", help="destination root (default raw)")
    args = parser.parse_args()

    if not SAFE.match(args.circuit):
        parser.error("--circuit may only contain letters, digits, '.', '_' and '-'")

    src, dst = Path(args.src), Path(args.dst)
    copied = skipped = 0
    # Only finished files: ingest's in-progress ".parquet.tmp" don't match.
    for f in sorted(src.glob("*/*/*.parquet")):
        session, channel = f.parent.parent.name, f.parent.name
        if not (SAFE.match(session) and SAFE.match(channel)):
            print(f"skipping {f}: unexpected folder name")
            continue
        target = (dst / f"circuit={args.circuit}" / f"session={session}"
                  / f"channel={channel}" / f.name)
        if target.exists():
            skipped += 1  # same name = same immutable file, nothing to do
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, target)
        copied += 1
    print(f"copied {copied} file(s), {skipped} already present, into {dst.resolve()}")


if __name__ == "__main__":
    main()
