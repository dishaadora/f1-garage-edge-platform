-- One headline row per driver per session: best lap, theoretical best
-- (best S1 + best S2 + best S3 from any representative laps), how much
-- time was left on the table, and the tyre strategy.

with laps as (

    select * from {{ ref('stg_laps') }}

),

stints as (

    select * from {{ ref('fct_tyre_stints') }}

),

per_driver as (

    select
        circuit,
        session_id,
        driver,
        any_value(team)                                          as team,
        count(*)                                                 as laps_completed,
        count(*) filter (where is_representative)                as representative_laps,
        min(lap_time_seconds) filter (where is_representative)   as best_lap_seconds,
        arg_min(lap_number, lap_time_seconds) filter (where is_representative)
                                                                 as best_lap_number,
        min(sector1_seconds) filter (where is_representative)    as best_sector1_seconds,
        min(sector2_seconds) filter (where is_representative)    as best_sector2_seconds,
        min(sector3_seconds) filter (where is_representative)    as best_sector3_seconds,
        arg_max(position, lap_number)                            as final_position
    from laps
    group by circuit, session_id, driver

),

strategy as (

    select
        circuit,
        session_id,
        driver,
        count(*)                                              as stints,
        string_agg(compound, ' > ' order by stint)            as tyre_strategy
    from stints
    group by circuit, session_id, driver

)

select
    p.*,
    round(p.best_sector1_seconds + p.best_sector2_seconds + p.best_sector3_seconds, 3)
                                                               as theoretical_best_lap_seconds,
    round(p.best_lap_seconds
          - (p.best_sector1_seconds + p.best_sector2_seconds + p.best_sector3_seconds), 3)
                                                               as gap_to_theoretical_best_seconds,
    s.stints,
    s.tyre_strategy
from per_driver as p
left join strategy as s
    on  s.circuit    = p.circuit
    and s.session_id = p.session_id
    and s.driver     = p.driver
