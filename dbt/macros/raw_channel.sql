{#
  raw_channel('laps') -> a read_parquet(...) over every circuit and session.

  hive_partitioning turns the folder names circuit=monza/session=.../
  channel=... into columns, so every model is season-wide for free: a new
  circuit's files just appear as new rows.
  - hive_types_autocast = false keeps those columns as text (a session id
    like 2024-monza-R must never be guessed as a date).
  - union_by_name = true lines files up by column name, so a file written by
    an older ingest version (fewer columns) still reads, with NULLs.
#}
{% macro raw_channel(channel) %}
read_parquet(
    '{{ var("raw_root") }}/circuit=*/session=*/channel={{ channel }}/*.parquet',
    hive_partitioning = true,
    hive_types_autocast = false,
    union_by_name = true
)
{% endmacro %}
