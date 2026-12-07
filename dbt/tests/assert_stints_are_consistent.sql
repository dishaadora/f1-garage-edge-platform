-- A stint is one continuous run on one set of tyres:
--   1. one compound only,
--   2. no missing laps between its first and last lap,
--   3. no overlap with the same driver's other stints.
-- Each failing stint is returned with the reason.

with stints as (

    select * from {{ ref('fct_tyre_stints') }}

)

select stint_id, 'more than one compound' as problem
from stints
where compounds_seen <> 1

union all

select stint_id, 'laps are not consecutive' as problem
from stints
where last_lap - first_lap + 1 <> laps_run

union all

select a.stint_id, 'overlaps stint ' || b.stint::varchar as problem
from stints as a
join stints as b
    on  a.circuit    = b.circuit
    and a.session_id = b.session_id
    and a.driver     = b.driver
    and a.stint      < b.stint
    and a.last_lap  >= b.first_lap
