-- One row per telemetry sample (~4 per second per car).

with source as (

    select * from {{ raw_channel('car_data') }}

),

deduplicated as (

    -- Same at-least-once reasoning as stg_laps: a sample is identified by
    -- car and session clock time; keep the latest-ingested copy.
    select *
    from source
    qualify row_number() over (
        partition by circuit, session, driver, session_time_seconds
        order by ingested_at_unix_ms desc
    ) = 1

)

select
    circuit || '|' || session || '|' || driver || '|' || session_time_seconds::varchar
                                            as sample_id,
    circuit,
    session                                 as session_id,
    driver,
    lap_number::integer                     as lap_number,
    session_time_seconds,
    speed                                   as speed_kph,
    throttle                                as throttle_pct,
    brake                                   as is_braking,
    rpm,
    n_gear::integer                         as gear,
    drs::integer                            as drs_code,
    -- FastF1 DRS codes: 10, 12 and 14 mean the flap is open; 0/1/8 mean
    -- closed or eligible-but-closed.
    coalesce(drs::integer in (10, 12, 14), false) as is_drs_open,
    to_timestamp(ingested_at_unix_ms / 1000) as ingested_at
from deduplicated
