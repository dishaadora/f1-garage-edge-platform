-- One row per completed lap: (circuit, session, driver, lap).
--
-- Cleans names and types, removes duplicates, and adds the flags every
-- downstream pace metric depends on.

with source as (

    select * from {{ raw_channel('laps') }}

),

deduplicated as (

    -- The pipeline is at-least-once: a replay retry or a re-run can deliver
    -- the same lap twice (in different files). Keep the most recently
    -- ingested copy so every mart counts each lap exactly once.
    select *
    from source
    where lap_number is not null
    qualify row_number() over (
        partition by circuit, session, driver, lap_number
        order by ingested_at_unix_ms desc
    ) = 1

),

renamed as (

    select
        circuit || '|' || session || '|' || driver || '|' || lap_number::varchar
                                                as lap_id,
        circuit,
        session                                 as session_id,
        driver,
        team,
        lap_number::integer                     as lap_number,
        stint::integer                          as stint,
        position::integer                       as position,
        upper(coalesce(compound, 'UNKNOWN'))    as compound,
        tyre_life::integer                      as tyre_age_laps,
        fresh_tyre                              as is_fresh_tyre,

        lap_time_seconds,
        sector1_seconds,
        sector2_seconds,
        sector3_seconds,

        speed_i1                                as speed_trap_i1_kph,
        speed_i2                                as speed_trap_i2_kph,
        speed_fl                                as speed_finish_line_kph,
        speed_st                                as speed_trap_kph,

        lap_start_seconds                       as lap_start_session_seconds,
        session_time_seconds                    as lap_end_session_seconds,

        pit_in_seconds is not null              as is_pit_in_lap,
        pit_out_seconds is not null             as is_pit_out_lap,
        track_status,
        -- FastF1 lists every track status seen during the lap ("1" green,
        -- "2" yellow, "4" safety car, "6"/"7" virtual safety car, ...).
        -- Only a lap that was green throughout is "1".
        coalesce(track_status = '1', false)     as is_green_flag,
        coalesce(deleted, false)                as is_deleted,
        coalesce(is_accurate, false)            as is_accurate,
        coalesce(is_personal_best, false)       as is_personal_best,

        to_timestamp(ingested_at_unix_ms / 1000) as ingested_at

    from deduplicated

)

select
    *,
    -- A lap you can compare pace with: accurately timed, not deleted, green
    -- flag throughout, and not slowed by entering or leaving the pits.
    -- Without this filter, safety-car and pit laps distort every average.
    (
        is_accurate
        and not is_deleted
        and is_green_flag
        and not is_pit_in_lap
        and not is_pit_out_lap
        and lap_time_seconds is not null
    ) as is_representative
from renamed
