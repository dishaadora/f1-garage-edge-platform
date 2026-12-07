"""
replay_session.py

Replays a historical F1 session as if it were happening live: reads
telemetry already pulled via FastF1, sorts every sample into one
combined timeline, and emits each row over HTTP at the same relative
pacing it originally occurred in (optionally sped up).

Two channels are sent:
  - car_data: ~4 telemetry samples/second (speed, throttle, RPM, ...)
  - laps:     one event per completed lap (lap and sector times, tyre
              compound and age, stint, pit timing), sent when the lap ends

This feeds your ingest service the way a real trackside feed would --
the ingest side shouldn't be able to tell the difference.

Usage:
    python replay_session.py --speed 10 --endpoint http://localhost:8080/ingest
"""

import argparse
import time
import json
import logging
from pathlib import Path

import fastf1
import pandas as pd
import requests

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("replay")


def load_combined_timeline(year: int, grand_prix: str, session_type: str,
                            drivers: list[str], cache_dir: str,
                            lap_numbers: list[int] | None = None,
                            lap_count: int = 5,
                            channels: tuple[str, ...] = ("car_data", "laps")) -> pd.DataFrame:
    """Pull telemetry for the given drivers and merge it into one
    time-sorted DataFrame, tagged by driver, lap number, and channel
    source.

    lap_numbers: specific laps to replay (e.g. [3, 4, 5]). Takes
    priority over lap_count when given.
    lap_count: if lap_numbers is None, replay each driver's earliest
    N completed laps. Default 5 keeps replay/ingest fast to iterate on
    while still proving multi-lap analysis works. Pass 0 to replay
    every completed lap -- realistic, but slow to re-run while testing.
    channels: which channels to send. ("laps",) alone sends one small
    event per lap and no telemetry, so a whole race for every driver is
    ~1,000 events instead of ~350,000 -- enough for sector/tyre analysis.
    drivers: driver codes, or ["ALL"] for every driver in the session.
    """
    Path(cache_dir).mkdir(exist_ok=True)
    fastf1.Cache.enable_cache(cache_dir)

    send_car = "car_data" in channels
    send_laps = LAPS_SOURCE in channels

    session = fastf1.get_session(year, grand_prix, session_type)
    # Telemetry is the slow, large part of a FastF1 load; skip it when no
    # car_data is being sent.
    session.load(laps=True, telemetry=send_car, weather=False, messages=False)

    if [d.upper() for d in drivers] == ["ALL"]:
        drivers = sorted(session.laps["Driver"].dropna().unique().tolist())
        log.info("Replaying all %d drivers: %s", len(drivers), " ".join(drivers))

    frames = []
    for driver in drivers:
        driver_laps = session.laps.pick_drivers(driver)
        if driver_laps.empty:
            log.warning("No laps found for driver %s, skipping", driver)
            continue

        if lap_numbers is not None:
            driver_laps = driver_laps[driver_laps["LapNumber"].isin(lap_numbers)]
            if driver_laps.empty:
                log.warning("Driver %s has none of the requested laps %s, skipping",
                            driver, lap_numbers)
                continue
        elif lap_count and lap_count > 0:
            # No specific laps requested -- default to the earliest
            # lap_count laps so replay/ingest stays fast during
            # development. Sort explicitly: lap order isn't guaranteed
            # by session.laps.pick_drivers()'s row order.
            driver_laps = driver_laps.sort_values("LapNumber").head(lap_count)
        # else: lap_count == 0 means "every completed lap" -- no filtering.

        # iterlaps() (not iterrows()) is required here: it yields proper
        # Lap objects with a working get_car_data() method, rather than
        # plain pandas Series.
        for _, lap in driver_laps.iterlaps():
            # One "laps" event per lap, emitted at the moment the lap
            # ends (lap["Time"]), the way a timing feed publishes it.
            # Emitted even if the lap's telemetry is missing below: the
            # lap still happened and its timing is still valid.
            if not send_laps:
                pass
            elif pd.isna(lap["Time"]):
                log.warning("Driver %s lap %s has no end time, no laps event",
                            driver, lap["LapNumber"])
            else:
                frames.append(pd.DataFrame([lap_to_row(lap, driver)]))

            if not send_car:
                continue

            car = lap.get_car_data()
            car = car.reset_index(drop=True)

            if car.empty:
                log.warning("Driver %s lap %s has no telemetry, skipping",
                            driver, lap["LapNumber"])
                continue

            # FastF1's car-data "Time" restarts at 0 for every lap; the
            # session-wide clock is "SessionTime". Use SessionTime as the
            # timeline key so laps (and drivers) replay in true order and
            # line up with the "laps" events, whose lap["Time"] is also
            # session time. (Before this fix, multi-lap replays interleaved
            # laps and session_time_seconds was really lap-relative.)
            car["Time"] = car["SessionTime"]
            car = car.drop(columns=["SessionTime"])

            # Prefix telemetry columns with "car_" so combined events (from
            # multiple drivers/channels/laps) can be told apart later.
            # - "Time" is left unprefixed: it's the sort key for the
            #   combined timeline below (session time, see above).
            # - "Source" is excluded entirely: FastF1's own telemetry
            #   already includes a native "Source" column (marking each
            #   row as "car" or "interpolation"), which collides with our
            #   own bookkeeping "Source" field ("car_data"/"pos_data") set
            #   below -- Go's case-insensitive JSON field matching would
            #   let whichever one appears later in the payload silently
            #   overwrite the other. Same reasoning excludes "LapNumber"
            #   as a precaution, even though FastF1's raw telemetry
            #   doesn't naturally carry that column.
            telemetry_cols = [c for c in car.columns
                               if c not in ("Time", "Source", "LapNumber")]
            car = car.rename(columns={c: f"car_{c}" for c in telemetry_cols})

            car["Driver"] = driver
            car["Source"] = "car_data"
            car["LapNumber"] = int(lap["LapNumber"])

            frames.append(car[["Time", "Driver", "Source", "LapNumber"] +
                               [f"car_{c}" for c in telemetry_cols]])

    if not frames:
        raise RuntimeError("No telemetry loaded for any requested driver/lap combination")

    combined = pd.concat(frames, ignore_index=True, sort=False)
    # Stable sort: a lap's final telemetry sample and its "laps" event can
    # share a timestamp; keep their original order.
    combined = combined.sort_values("Time", kind="stable").reset_index(drop=True)
    n_laps = int((combined["Source"] == LAPS_SOURCE).sum())
    log.info("Combined timeline: %d events (%d telemetry, %d laps) across %d driver(s)",
              len(combined), len(combined) - n_laps, n_laps, len(drivers))
    return combined


LAPS_SOURCE = "laps"

# FastF1 laps column -> JSON key sent to the ingest service ("laps" schema
# in ingest/main.go). Timedelta columns become seconds via _to_json_safe.
LAP_FIELDS = {
    "Team": "team",
    "LapStartTime": "lap_start_seconds",
    "LapTime": "lap_time_seconds",
    "Sector1Time": "sector1_seconds",
    "Sector2Time": "sector2_seconds",
    "Sector3Time": "sector3_seconds",
    "SpeedI1": "speed_i1",
    "SpeedI2": "speed_i2",
    "SpeedFL": "speed_fl",
    "SpeedST": "speed_st",
    "Compound": "compound",
    "TyreLife": "tyre_life",
    "FreshTyre": "fresh_tyre",
    "Stint": "stint",
    "Position": "position",
    "PitInTime": "pit_in_seconds",
    "PitOutTime": "pit_out_seconds",
    "TrackStatus": "track_status",
    "IsPersonalBest": "is_personal_best",
    "Deleted": "deleted",
    "IsAccurate": "is_accurate",
}

# FastF1 stores these as floats (1.0, 2.0) but they are whole numbers; the
# Go side decodes them as integers and would reject "1.0".
LAP_INT_FIELDS = {"tyre_life", "stint", "position"}


def lap_to_row(lap: pd.Series, driver: str) -> dict:
    """One timeline row for a completed lap. Its lap fields are prefixed
    "lap_" so row_to_event() can tell them apart from "car_" telemetry."""
    row = {
        "Time": lap["Time"],
        "Driver": driver,
        "Source": LAPS_SOURCE,
        "LapNumber": int(lap["LapNumber"]),
    }
    for col, key in LAP_FIELDS.items():
        row[f"lap_{key}"] = lap.get(col)
    return row


def _to_json_safe(val):
    """Convert a single pandas/numpy scalar into something the stdlib
    json module can actually serialize. FastF1 telemetry mixes several
    non-JSON-native types in one row (Timedelta, Timestamp, numpy
    int64/float64/bool_), so this handles the whole family at once
    rather than patching one type per bug report."""
    if pd.isna(val):
        return None
    if isinstance(val, pd.Timedelta):
        return val.total_seconds()
    if isinstance(val, pd.Timestamp):
        return val.isoformat()
    if hasattr(val, "item"):
        # Covers numpy scalar types: int64, float64, bool_, etc.
        # .item() unwraps them to a plain Python int/float/bool.
        return val.item()
    return val


def row_to_event(row: pd.Series) -> dict:
    """Serialize one telemetry row into the JSON shape the ingest
    service expects. Adjust field names to match your Go service."""
    event = {
        "driver": row["Driver"],
        "source": row["Source"],
        "lap_number": _to_json_safe(row["LapNumber"]),
        "session_time_seconds": row["Time"].total_seconds(),
    }
    # Each row carries only its own channel's fields; the other channel's
    # columns are NaN from the concat and are left out entirely.
    prefix = "lap_" if row["Source"] == LAPS_SOURCE else "car_"
    for col in row.index:
        if col.startswith(prefix):
            key = col[len(prefix):]
            value = _to_json_safe(row[col])
            if key in LAP_INT_FIELDS and value is not None:
                value = int(value)
            event[key] = value
    return event


def send_event(endpoint: str, event: dict, timeout: float = 1.0) -> None:
    try:
        requests.post(endpoint, json=event, timeout=timeout)
    except requests.RequestException as e:
        # Don't crash the replay if the ingest side is briefly down --
        # log it and keep going, same as a real flaky uplink would.
        log.warning("Failed to send event: %s", e)


def replay(timeline: pd.DataFrame, endpoint: str, speed: float, loop: bool,
           start_offset_seconds: float = 0.0) -> None:
    if start_offset_seconds:
        timeline = timeline[timeline["Time"].dt.total_seconds() >= start_offset_seconds].reset_index(drop=True)

    while True:
        prev_time = None
        for _, row in timeline.iterrows():
            current_time = row["Time"].total_seconds()
            if prev_time is not None:
                gap = (current_time - prev_time) / speed
                if gap > 0:
                    time.sleep(gap)
            send_event(endpoint, row_to_event(row))
            prev_time = current_time

        log.info("Replay finished (%d events).", len(timeline))
        if not loop:
            break
        log.info("Looping back to start...")


def main():
    parser = argparse.ArgumentParser(description="Replay historical F1 telemetry as a live feed.")
    parser.add_argument("--year", type=int, default=2024)
    parser.add_argument("--grand-prix", type=str, default="Monza")
    parser.add_argument("--session-type", type=str, default="R")
    parser.add_argument("--drivers", type=str, nargs="+", default=["VER"],
                         help="Driver codes to replay, e.g. VER HAM, or ALL for every driver")
    parser.add_argument("--laps", type=int, nargs="+", default=None,
                         help="Specific lap numbers to replay, e.g. 3 4 5. "
                              "Overrides --lap-count when given.")
    parser.add_argument("--lap-count", type=int, default=5,
                         help="Replay each driver's earliest N completed laps "
                              "(default 5). Use 0 to replay every lap (slower). "
                              "Ignored if --laps is given.")
    parser.add_argument("--endpoint", type=str, default="http://localhost:8080/ingest")
    parser.add_argument("--speed", type=float, default=1.0,
                         help="Playback speed multiplier. 1 = real-time, 10 = 10x faster.")
    parser.add_argument("--loop", action="store_true")
    parser.add_argument("--start-offset", type=float, default=0.0,
                         help="Skip ahead this many seconds into the session.")
    parser.add_argument("--cache-dir", type=str, default="./ff1_cache")
    parser.add_argument("--channels", nargs="+", choices=["car_data", LAPS_SOURCE],
                         default=["car_data", LAPS_SOURCE],
                         help="Channels to send (default both). '--channels laps' "
                              "sends only lap timing: fast enough for a whole race, "
                              "e.g. --drivers ALL --lap-count 0 --channels laps.")
    args = parser.parse_args()

    timeline = load_combined_timeline(
        args.year, args.grand_prix, args.session_type, args.drivers, args.cache_dir,
        lap_numbers=args.laps, lap_count=args.lap_count, channels=tuple(args.channels)
    )
    replay(timeline, args.endpoint, args.speed, args.loop, args.start_offset)


if __name__ == "__main__":
    main()