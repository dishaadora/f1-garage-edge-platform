-- Telemetry summarised to one row per lap, ready to join onto lap timing.
--
-- Percentages are shares of samples. Samples arrive at a roughly steady
-- rate (~4 Hz), so a share of samples approximates a share of lap time.

select
    circuit,
    session_id,
    driver,
    lap_number,
    count(*)                                        as telemetry_samples,
    max(speed_kph)                                  as top_speed_kph,
    round(avg(speed_kph), 1)                        as avg_speed_kph,
    round(100 * avg((throttle_pct >= 99)::integer), 1) as full_throttle_pct,
    round(100 * avg(is_braking::integer), 1)        as braking_pct,
    round(100 * avg(is_drs_open::integer), 1)       as drs_open_pct
from {{ ref('stg_car_data') }}
where lap_number is not null
group by circuit, session_id, driver, lap_number
