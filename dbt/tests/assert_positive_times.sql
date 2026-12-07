-- Lap and sector times must be positive when present.
select lap_id
from {{ ref('stg_laps') }}
where lap_time_seconds <= 0
   or sector1_seconds <= 0
   or sector2_seconds <= 0
   or sector3_seconds <= 0
