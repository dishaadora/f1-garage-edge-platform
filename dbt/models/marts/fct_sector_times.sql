-- Sector times: one row per (circuit, session, driver, lap, sector), with
-- the driver's and the session's best for that sector.
--
-- "Long" format (one row per sector rather than three columns) so questions
-- like "where does a driver lose time?" are a simple GROUP BY sector.
-- Bests only count representative laps (see stg_laps).

with laps as (

    select * from {{ ref('stg_laps') }}

),

sectors as (

    {% for n in [1, 2, 3] %}
    select
        lap_id, circuit, session_id, driver, team, lap_number, stint,
        compound, tyre_age_laps, is_representative,
        {{ n }}                    as sector,
        sector{{ n }}_seconds      as sector_seconds
    from laps
    {% if not loop.last %}union all{% endif %}
    {% endfor %}

),

with_bests as (

    select
        *,
        min(case when is_representative then sector_seconds end) over (
            partition by circuit, session_id, driver, sector
        ) as driver_best_sector_seconds,
        min(case when is_representative then sector_seconds end) over (
            partition by circuit, session_id, sector
        ) as session_best_sector_seconds
    from sectors
    -- Lap 1 has no sector-1 time (standing start); missing sectors are
    -- simply absent rather than NULL rows.
    where sector_seconds is not null

)

select
    lap_id || '|S' || sector::varchar                         as sector_id,
    *,
    round(sector_seconds - driver_best_sector_seconds, 3)     as delta_to_driver_best_seconds,
    round(sector_seconds - session_best_sector_seconds, 3)    as delta_to_session_best_seconds,
    coalesce(is_representative and sector_seconds = driver_best_sector_seconds, false)
                                                              as is_driver_best,
    coalesce(is_representative and sector_seconds = session_best_sector_seconds, false)
                                                              as is_session_best
from with_bests
