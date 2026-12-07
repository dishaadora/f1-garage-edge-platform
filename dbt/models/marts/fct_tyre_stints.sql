-- Tyre stints: one row per (circuit, session, driver, stint).
--
-- degradation_seconds_per_lap is the slope of lap time against tyre age
-- over representative laps. Read it with care: the car also gets lighter
-- as fuel burns (worth very roughly 0.03-0.06 s per lap), which hides part
-- of the tyre wear, so the slope UNDERSTATES true degradation and can even
-- be negative on a hard, low-wear stint. It's best for comparing stints
-- with each other, not as an absolute number. is_degradation_reliable
-- flags stints with too few clean laps to fit a slope.

with laps as (

    select * from {{ ref('stg_laps') }}
    where stint is not null

)

select
    circuit || '|' || session_id || '|' || driver || '|' || stint::varchar as stint_id,
    circuit,
    session_id,
    driver,
    any_value(team)                                     as team,
    stint,
    arg_min(compound, lap_number)                       as compound,
    count(distinct compound)                            as compounds_seen,
    arg_min(is_fresh_tyre, lap_number)                  as started_on_fresh_tyre,
    min(lap_number)                                     as first_lap,
    max(lap_number)                                     as last_lap,
    count(*)                                            as laps_run,
    min(tyre_age_laps)                                  as tyre_age_at_start_laps,
    max(tyre_age_laps)                                  as tyre_age_at_end_laps,
    count(*) filter (where is_representative)           as representative_laps,
    round(median(lap_time_seconds) filter (where is_representative), 3)
                                                        as median_pace_seconds,
    round(min(lap_time_seconds) filter (where is_representative), 3)
                                                        as best_lap_seconds,
    round(regr_slope(lap_time_seconds, tyre_age_laps) filter (where is_representative), 4)
                                                        as degradation_seconds_per_lap,
    count(*) filter (where is_representative) >= 5      as is_degradation_reliable
from laps
group by circuit, session_id, driver, stint
