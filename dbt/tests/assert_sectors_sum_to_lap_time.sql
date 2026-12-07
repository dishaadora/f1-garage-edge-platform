-- Fails on any lap where all three sectors exist but don't add up to the
-- lap time (allowing 0.01 s for timing rounding). A mismatch would mean the
-- lap and sector fields got crossed somewhere in replay/ingest.
select
    lap_id,
    lap_time_seconds,
    sector1_seconds + sector2_seconds + sector3_seconds as sector_sum
from {{ ref('stg_laps') }}
where lap_time_seconds is not null
  and sector1_seconds is not null
  and sector2_seconds is not null
  and sector3_seconds is not null
  and abs(sector1_seconds + sector2_seconds + sector3_seconds - lap_time_seconds) > 0.01
