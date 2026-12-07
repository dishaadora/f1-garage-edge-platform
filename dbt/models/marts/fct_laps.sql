-- Lap summaries: one row per (circuit, session, driver, lap), lap timing
-- plus that lap's telemetry summary (NULL where no telemetry was ingested).

with laps as (

    select * from {{ ref('stg_laps') }}

),

telemetry as (

    select * from {{ ref('int_lap_telemetry') }}

),

joined as (

    select
        laps.*,
        telemetry.telemetry_samples,
        telemetry.top_speed_kph,
        telemetry.avg_speed_kph,
        telemetry.full_throttle_pct,
        telemetry.braking_pct,
        telemetry.drs_open_pct,
        -- Best representative lap of this driver in this session.
        min(case when laps.is_representative then laps.lap_time_seconds end) over (
            partition by laps.circuit, laps.session_id, laps.driver
        ) as driver_best_lap_seconds
    from laps
    left join telemetry
        on  telemetry.circuit    = laps.circuit
        and telemetry.session_id = laps.session_id
        and telemetry.driver     = laps.driver
        and telemetry.lap_number = laps.lap_number

)

select
    *,
    round(lap_time_seconds - driver_best_lap_seconds, 3) as gap_to_driver_best_seconds
from joined
