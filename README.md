# F1 Garage Edge Platform

An edge-to-cloud telemetry platform that simulates the infrastructure problem an
F1 race team faces every weekend: rebuild identical trackside compute at a new
circuit, over an unreliable link, while still delivering season-wide analytics
back at the factory.

> **Status:** Early build. See [Roadmap](#roadmap) for what's done vs. planned.

## The problem

An F1 season runs ~24 races a year, each at a different circuit — sometimes a
different continent the week after. For every one of those weekends, the team:

- Rebuilds its trackside "garage" compute from scratch
- Streams live car telemetry (speed, throttle, brake, gear, GPS, ~10 samples/sec
  per channel) that race engineers need to query **in seconds**, not after a
  cloud round-trip
- Relies on an uplink back to the factory that is often unreliable — shared
  venue infrastructure, satellite backhaul, congested networks
- Still needs that same data permanently archived and queryable across the
  whole season once it's off the local machine

That's a distributed-systems problem wearing a motorsport costume: you need a
**fast, local, offline-tolerant tier** at the track, and a **durable,
aggregated, queryable-at-scale tier** in the cloud, kept in sync whenever the
link allows.

## What this project builds

A reproducible "garage in a box" stack:

- **Terraform** provisions an identical trackside node for any circuit
- **Helm** deploys the ingest + query services onto it as one package
- A **Go** service ingests the telemetry feed and writes it locally as Parquet
- **DuckDB** answers engineer queries against that local data instantly, with
  zero network dependency
- A sync worker ships data to **Amazon S3** whenever connectivity allows, with
  retry logic for a flaky uplink
- **dbt** (on DuckDB, via `dbt-duckdb`) builds season-wide analytics marts
  (lap summaries, sector times, tyre stints) from the synced data
- **Prometheus + Grafana** monitor the garage rig itself — event rates,
  buffered rows, flush latency, S3 sync backlog, alerts
- **Loki** holds logs for debugging a failed session after the fact

## A note on the data (read this first)

There is no way to attach to a live F1 session as an individual, so this
project **replays historical telemetry** (via [FastF1](https://github.com/theOehrly/Fast-F1))
at real-time or sped-up pace to simulate a session happening right now. The
`replay/` scripts stand in for the actual trackside data feed. Everything
downstream of that — ingest, storage, sync, observability — behaves exactly as
it would against a real feed; only the source is simulated. This is stated
plainly here rather than left for a reviewer to discover.

## Architecture

```
 ┌─────────────────────────── Trackside (per circuit) ───────────────────────────┐
 │                                                                                │
 │   replay/*.py  ──HTTP──▶  Go ingest service  ──writes──▶  Parquet (local)     │
 │  (simulated feed)                                              │              │
 │                                                                 ▼              │
 │                                                         DuckDB (local queries) │
 │                                                                 │              │
 │                                                          sync worker           │
 └─────────────────────────────────────────────────────────────┼────────────────┘
                                                                  │ (when link is up)
                                                                  ▼
 ┌──────────────────────────────── Cloud (AWS) ──────────────────────────────────┐
 │   S3 (raw Parquet)  ──▶  dbt on DuckDB  ──▶  season-wide marts (Parquet)      │
 └────────────────────────────────────────────────────────────────────────────────┘

 Observability (on each node): Prometheus ── Loki (via Alloy) ── Grafana
 Provisioning: Terraform (nodes) + Helm (services), same chart at every circuit
```

**Why S3 + dbt on DuckDB (and not GCS/BigQuery or Spark/Redshift):** the
trackside nodes already run on AWS, so S3 keeps everything in one cloud and one
IAM model (each node's role can write only to its own prefix, with no access
keys on the box). DuckDB reads the Parquet files in S3 directly, so the marts
need no warehouse cluster to pay for. At a season of telemetry that is plenty;
a warehouse would be the next step only at far larger scale.

## Data channels

Each channel is a separate Parquet folder per session
(`<data-dir>/<session>/<channel>/`) and a SQL view of the same name.

| Channel | Rows | Key columns | Used for |
|---|---|---|---|
| `car_data` | ~4 per second per car | `speed`, `throttle`, `brake`, `rpm`, `n_gear`, `drs`, `session_time_seconds` | Traces, top speed, braking points |
| `laps` | 1 per completed lap, sent when the lap ends | `lap_time_seconds`, `sector1/2/3_seconds`, `compound`, `tyre_life`, `fresh_tyre`, `stint`, `position`, `pit_in/out_seconds`, `speed_i1/i2/fl/st`, `track_status`, `is_accurate` | Sector times, tyre stints, pit stops |
| `pos_data` | reserved | X/Y/Z position | Not replayed yet |

`laps` comes from FastF1's lap timing, which is where sector times and tyre
compounds live (they are not part of car telemetry). It has its own schema, so
it is a separate channel rather than mostly-empty columns on `car_data`. Lap 1
has no sector-1 time (standing start), so timing columns are nullable.

Example queries:

```sql
-- Sector times per lap
SELECT driver, lap_number, sector1_seconds, sector2_seconds, sector3_seconds, lap_time_seconds
FROM laps ORDER BY driver, lap_number;

-- Tyre stints
SELECT driver, stint, compound, min(lap_number) AS first_lap, max(lap_number) AS last_lap,
       count(*) AS laps, round(avg(lap_time_seconds), 3) AS avg_lap_s
FROM laps WHERE is_accurate GROUP BY ALL ORDER BY driver, stint;

-- Top speed per lap, joined to the tyre it was set on
SELECT c.lap_number, l.compound, l.tyre_life, max(c.speed) AS top_speed
FROM car_data c JOIN laps l USING (driver, lap_number) GROUP BY ALL ORDER BY 1;
```

## Tech stack

| Layer | Tools |
|---|---|
| Languages | Python, Go, SQL |
| Local storage / query | Parquet, DuckDB |
| Cloud data | Amazon S3, dbt (`dbt-duckdb`) |
| Infra | Terraform, Helm, Kubernetes (k3s, kind), Docker, AWS (EC2, VPC, IAM, SSM), GHCR |
| Observability | Prometheus (client_golang, prometheus_client), Grafana, Loki, Grafana Alloy |

## Repo structure

```
replay/          Python: session exploration + simulated live replay (car_data + laps)
ingest/          Go: telemetry ingest service (writes local Parquet per channel)
query/           DuckDB query API (query_api.py) and local CLI (query-session.py)
sync/            Python: S3 sync worker (ships finished Parquet to S3)
garage-stack/    Helm chart for the trackside stack (ingest + query + optional sync
                 + optional observability; alert rules and dashboards in files/)
terraform/       Provisions a trackside node per circuit on AWS
terraform/shared Long-lived shared resources (the S3 telemetry bucket)
docs/            Architecture notes
dbt/             dbt-duckdb project: staging models + marts over the synced Parquet
```

## Getting started (local)

```powershell
pip install fastf1 pandas pyarrow requests duckdb

# 1. Start the ingest service (writes Parquet under .\data\2024-monza-R\<channel>\)
cd ingest
go run . --session-id 2024-monza-R --data-dir ..\data --flush-interval 5s
# (in a second terminal)

# 2. Replay 3 laps of a historical session at 20x speed (sends car_data + laps)
python replay\replay-session.py --drivers VER --lap-count 3 --speed 20 `
    --endpoint http://localhost:8080/ingest

# 3. Query it
python query\query-session.py --session-id 2024-monza-R `
    --sql "SELECT lap_number, compound, tyre_life, sector1_seconds, sector2_seconds, sector3_seconds FROM laps"
```

Or run the whole stack with `docker compose up`, or on a local Kubernetes
cluster with kind and the `garage-stack/` Helm chart.

## Deploy to AWS (one trackside node per circuit)

`terraform/` provisions one self-contained node per circuit. Each circuit is a
Terraform **workspace** with its own state, VPC, subnet, security group, IAM
role and EC2 instance, so destroying one circuit cannot touch another.

On first boot the instance (`t3.small`, Amazon Linux 2023) installs k3s and
Helm, clones this repo and deploys `garage-stack/` with the public images
`ghcr.io/dishaadora/f1-ingest` and `ghcr.io/dishaadora/f1-query`.

```
laptop ──HTTP──▶ [Security group: 30080/30081 from your IP only]
                    └─ EC2 (k3s) ─▶ ingest pod ─▶ /data/garage-stack (Parquet) ◀─ query pod (DuckDB)
```

**Prerequisites:** Terraform ≥ 1.5, AWS CLI v2 with a profile named `garage`,
and (optional) the AWS Session Manager plugin. Region defaults to
`ap-southeast-2`.

```powershell
cd terraform
.\bring-up.ps1 -Circuit monza -SessionId 2024-monza-R   # review plan: 13 to add, type yes

# Boot takes ~3-5 min after apply. Then send telemetry and query it:
python ..\replay\replay-session.py --endpoint http://<public_ip>:30080/ingest --lap-count 1 --speed 10
Invoke-RestMethod http://<public_ip>:30081/query -Method Post -ContentType 'application/json' `
    -Body '{"sql": "SELECT count(*), max(Speed) FROM car_data"}'

.\tear-down.ps1 -Circuit monza                          # always tear down after a session
```

**Security choices**
- No SSH and no port 22. Shell access goes through **SSM Session Manager**
  (EC2 → Connect → Session Manager, or the `ssm_command` output).
- Only the two NodePorts are open, and only to your current IP as a `/32`.
  `0.0.0.0/0` is rejected by variable validation. If your IP changes, re-run
  `bring-up.ps1` with the **same** `-SessionId` to update the rule.
- IMDSv2 required, encrypted gp3 root volume.

**Verified on AWS (2026-12-05, Sydney):** apply created 13 resources; both
images pulled and started; a 1-lap Monza replay (345 events) was queryable
through DuckDB with no restart (top speed 328 km/h); a second circuit
(`silverstone`) was brought up and destroyed while `monza` kept serving its
data; full teardown left no project resources behind.

**Cost:** about US$0.03/hour per node (`t3.small` + public IPv4; 20 GB gp3 is
within free tier). After `tear-down.ps1` nothing is left running or billed.

**Observed:** India → Sydney round trip is ~280 ms and the replay sends one
event per request, so a 345-event lap took ~110 s regardless of `--speed`.
One request hit the replay's 1 s client timeout but was still stored: a
timeout means *unknown*, not *failed*. Batching and idempotent event IDs are
planned for the resilience stage.

## Sync to S3 (Stage 4)

A third container, the **sync worker** (`sync/`), ships each finished
Parquet file from the node to Amazon S3. It never blocks ingest or queries:
if the uplink is down, the node keeps working locally and the worker builds
a backlog that it uploads once the link is back.

```
ingest ─▶ /data/garage-stack/<session>/<channel>/*.parquet ─▶ sync worker ──HTTPS──▶ S3
                                     │                            (when the link is up)
                                query (DuckDB)
```

**How it works**
- Every 30 s it uploads finished `*.parquet` files, oldest first. Ingest's
  `.tmp` files (still being written) are never picked up.
- After S3 confirms an upload it writes a `<file>.parquet.synced` marker
  next to the file. Re-uploading after a crash is harmless: files never
  change after they're written, and the S3 key comes from the file name.
- On failure it backs off exponentially (30 s → 60 s → … → 5 min) and logs
  the backlog size.
- S3 layout (Hive-style partitions, so DuckDB/dbt can filter by folder):
  `s3://<bucket>/circuit=<circuit>/session=<session>/channel=<channel>/<file>.parquet`

**Security**
- No access keys anywhere. The worker uses the node's IAM role, and that
  role can only **upload** (`s3:PutObject`), only under
  `circuit=<its own circuit>/`. It can't read, list or delete, and one
  circuit can't write into another's folder.
- The bucket is private, encrypted (SSE-S3), and refuses non-HTTPS requests.
- The node's metadata hop limit is 2 so a pod can fetch the role's
  credentials (IMDSv2 still required).

**Setup (once):** the bucket lives in `terraform/shared/`, a separate
Terraform root, so tearing down circuits can never delete the synced data.

```powershell
cd terraform\shared
terraform init
terraform apply          # creates f1-garage-telemetry-<account-id>
cd ..
.\bring-up.ps1 -Circuit monza -SessionId 2024-monza-R   # now 14 to add: + the S3 upload policy
```

`bring-up.ps1` turns sync on automatically when the shared bucket exists
(`-NoSync` skips it). The image is `ghcr.io/dishaadora/f1-sync`.

**Why no "move to cheaper storage" lifecycle rule:** the files are small
(KBs). S3 Standard-IA bills every object as at least 128 KB and
Intelligent-Tiering doesn't tier objects under 128 KB, so a transition would
*raise* the cost. Compacting small files into larger ones comes first; the
bucket only has a rule to clean up abandoned multipart uploads.

**Try it locally (no AWS):** `docker compose up` also starts an S3 mock
(`adobe/s3mock`) and the sync worker; replay to `localhost:8080`, then list
`http://localhost:9090/f1-garage-local?list-type=2`.

**Verified locally (2026-12-06):** all finished files uploaded with
byte-identical content and correct keys; `.tmp` files skipped; with S3
stopped the worker kept a backlog and backed off, then drained it when S3
returned.

**Verified on AWS (2026-12-06, Sydney):**
- Shared bucket applied (5 resources); Monza node with sync (14 resources).
  A 1-lap replay landed in S3 under `circuit=monza/session=2024-monza-R/`
  within one sync interval, using only the node's IAM role from inside a pod.
- Permission boundary, tested from the node: upload under `circuit=monza/`
  allowed; upload under `circuit=silverstone/`, list, read and delete all
  `AccessDenied`.
- Simulated uplink outage (an iptables rule blocking only the pods' outbound
  HTTPS): ingest and queries kept working, the worker backed off 60 s → 120 s
  with a backlog of 27 files, and uploaded all 27 on the first retry after
  the link returned. 0 files lost.
- After `tear-down.ps1`, the bucket still held all 55 objects.
- Files average ~3 KB (one per channel per 5 s flush): compaction is the
  next cost/performance step.

## Analytics with dbt (Stage 4)

`dbt/` turns the raw Parquet (in S3, or a local copy) into tested,
season-wide tables, using **dbt-duckdb**: DuckDB reads Parquet straight
from S3, so there is no warehouse to run or pay for.

```
raw Parquet  circuit=*/session=*/channel=*/        (S3 bucket, or dbt/raw/)
  └─ staging (views)       stg_laps, stg_car_data       clean, typed, de-duplicated, flagged
      └─ intermediate      int_lap_telemetry            telemetry summarised per lap
          └─ marts (tables)
               fct_laps                      lap summaries + telemetry + gap to driver's best
               fct_sector_times              one row per sector, with driver and session bests
               fct_tyre_stints               compound, laps, median pace, degradation per lap
               mart_driver_session_summary   best vs theoretical best lap, tyre strategy
```

**Design choices**
- **Hive partitions make every model season-wide.** Reading
  `circuit=*/session=*/channel=laps/*.parquet` with `hive_partitioning`
  turns folder names into `circuit` and `session` columns, so a new
  circuit's data appears as new rows with no model changes.
- **Duplicate removal in staging.** Delivery is at-least-once (a replay
  retry or re-run can send the same event twice), so staging keeps one copy
  per lap and per sample. Verified: 2 duplicate laps and 680 duplicate
  samples in the dev data were removed.
- **`is_representative` laps:** accurately timed, not deleted, green flag
  throughout, not an in/out lap. Every pace metric uses only these, so
  safety-car and pit laps don't distort averages.
- **Degradation is honest about fuel.** The slope of lap time against tyre
  age understates tyre wear because the car gets lighter as fuel burns, so
  it can even be negative. It's documented as a comparison metric, with a
  flag when a stint has fewer than 5 clean laps.
- **No secrets in `profiles.yml`.** S3 is read through DuckDB's AWS
  credential chain using the `garage` CLI profile.

**Tests (25, all passing):** unique/not-null keys, accepted tyre compounds,
sector → lap relationships, plus custom checks that S1+S2+S3 equals the lap
time (±0.01 s), times are positive, and each stint is one compound, has
consecutive laps and doesn't overlap another stint.

**Run it**

```powershell
cd dbt
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt

# Option A: local copy (offline, repeatable)
python load_raw.py --from ..\ingest\data --circuit monza          # from a local ingest run
aws s3 sync s3://<bucket> raw/ --profile garage --exclude "*" --include "circuit=*"   # and/or mirror S3
.\.venv\Scripts\dbt build

# Option B: read the bucket directly
$env:F1_RAW_ROOT = "s3://<bucket>"; .\.venv\Scripts\dbt build

.\.venv\Scripts\dbt docs generate; .\.venv\Scripts\dbt docs serve   # catalogue + lineage graph
```

Marts land in `dbt/f1_garage.duckdb`. The mart **tables** can be queried
with no AWS credentials; the staging **views** read raw files on every
query, so in S3 mode they need the credential chain.

**Dev data:** a full race through AWS would take hours (one event per
request, ~280 ms each to Sydney), so the replay has `--channels laps` and
`--drivers ALL`: the whole 2024 Monza race's lap timing for all 20 drivers
is ~1,000 events, about 30 s through a local ingest:

```powershell
python replay\replay-session.py --drivers ALL --lap-count 0 --channels laps --speed 1000
```

**Verified (2026-12-07):** `dbt build` passes (7 models, 25 tests) on the
local copy (1,008 laps, 20 drivers, 4,917 telemetry samples) and directly
against the S3 bucket. The results match the real race: Leclerc won on a
one-stop (MEDIUM > HARD), ahead of the two-stopping McLarens.

## Observability (Stage 5)

![Grafana "Garage node" dashboard during a replay: event rate, rows buffered, S3 backlog, flush duration](docs/images/observability.png)

Every node watches itself, so a failed session can be diagnosed on the
spot or afterwards, with no cloud dependency:

```
ingest :9101 ┐                                ┌─ alert rules (5)
query  :9102 ├─▶ Prometheus (scrape 15 s) ───┤
sync   :9103 ┘                                └─▶ Grafana  ◀── Loki ◀── Alloy ◀── pod logs
```

**What each service reports**
| Service | Metrics | The question they answer |
|---|---|---|
| ingest (Go, `client_golang`) | events by channel and result, rows buffered, flush duration, files and rows written, flush errors, dropped rows | Is data arriving, piling up in memory, reaching disk? |
| sync (`prometheus_client`) | backlog files, uploads, bytes, upload duration, failed passes, last upload time | How stale is the cloud copy? Is the uplink down? |
| query (`prometheus_client`) | requests by status, latency histogram, rows returned, which views are ready | Are queries working and fast? |

**Alerts** (`garage-stack/files/alerts.yml`): `GarageServiceDown`,
`TelemetryFeedStopped`, `IngestRejectingEvents`, `IngestFlushFailing`,
`SyncStalled`. They show in Prometheus and on the dashboard. There's no
Alertmanager yet, so they don't notify anyone; that's the next step for a
real team.

**Design choices**
- **Small single-instance components, not `kube-prometheus-stack`.** That
  chart needs over 1 GB of RAM; the AWS node (t3.small) has 2 GB in
  total. Measured peak for the whole stack: about 820 MB (below).
- **Metrics on separate, internal-only ports.** Ingest and query are
  NodePorts reachable from outside; their `/metrics` ports have ClusterIP
  Services, reachable only inside the cluster.
- **Bounded labels.** A rejected event's unknown `source` is counted under
  `channel="unknown"`, never as its own label value, so a bad client can't
  create unlimited time series.
- **Logs through the Kubernetes API.** Alloy needs only a namespaced Role
  (read pods and pod logs) instead of root and host mounts. Alloy replaces
  Promtail, which reached end of life.
- **Dashboards and data sources as code.** Provisioned from
  `garage-stack/files/`, so every node gets the same dashboard and changes
  go through git.
- **Grafana is never public.** Anonymous users can view but not edit
  (editing returns 403). The admin password is generated by Helm into a
  Secret, not stored in git. On AWS it's reached through an SSM
  port-forward; port 30300 is not in the security group.
- **emptyDir storage.** Metrics and logs survive container restarts but
  not pod deletion. That's acceptable for a node that lives one race
  weekend; the telemetry itself (Parquet + S3) is what's kept.

**Run it on kind**

```powershell
helm upgrade --install garage-stack .\garage-stack --set observability.enabled=true
kubectl port-forward svc/garage-stack-grafana 3000:3000    # http://localhost:3000
# admin password (only needed to edit):
kubectl get secret garage-stack-grafana -o jsonpath="{.data.admin-password}"   # base64
```

On AWS, `terraform output grafana_tunnel` prints the SSM port-forward
command (observability is on by default; `-var observability=false` turns
it off).

**Verified on kind (2026-12-07)**
- All 7 scrape targets up; all 5 rules valid (`promtool`); Loki and Alloy
  configs validated by their own tools before deploying.
- Replayed 3,949 events (3 drivers' telemetry plus laps). Every dashboard
  query returns data, and Loki receives logs from all components.
- Every alert was triggered on purpose:
  - query API scaled to 0 → `GarageServiceDown` fired after about 1 min
    and cleared on restore;
  - replay ended → `TelemetryFeedStopped` fired after about 3 min;
  - S3 endpoint down → backlog rose to 23 files, 5 failed passes with
    backoff, `SyncStalled` fired after 10 min. On restore, all 23 uploaded
    in one pass, the backlog returned to 0 and the alert cleared.
- Peak memory over 30 min: Grafana 262 MB, Loki 132, Prometheus 111,
  ingest 110, Alloy 84, query 82, sync 44 (total about 820 MB). No
  restarts or out-of-memory kills.
- **Found by the dashboard:** Parquet flushes on kind take 0.25 to 1 s
  (some over 16 s under replay load). The same code natively on Windows
  takes about 25 ms per flush. The likely cause is disk syncs (`fsync`)
  inside Docker Desktop's VM, not the code; ingest takes the rows out of
  the buffer before writing, so slow writes never delay incoming events.
  The AWS run will show the number on a real EBS disk.
- Not yet run on AWS: the fit beside k3s on a t3.small still has to be
  confirmed there.

## Roadmap

- [x] Stage 0 — Data exploration (FastF1 session shape, channels, sample rate), Replay engine (simulated live telemetry feed)
- [x] Stage 1 — Local ingest pipeline + multi-lap support (Go service → Parquet → DuckDB queries)
- [x] Stage 2 — Containerize + Helm chart
- [x] Stage 3 — Terraform provisioning for trackside nodes (AWS, one workspace per circuit)
- [x] Stage 4 — Cloud sync worker (node → S3) + dbt marts on DuckDB (lap summaries, sector times, tyre stints). Sync verified on AWS including an outage test; dbt verified locally and against S3. *Follow-up: compact small Parquet files.*
- [ ] Stage 5 — Observability (Prometheus, Grafana, Loki). *Built and verified on kind, including every alert; AWS run pending.*
- [ ] Stage 6 — Resilience testing (kill the network, kill a pod, fill the disk)

## License

MIT