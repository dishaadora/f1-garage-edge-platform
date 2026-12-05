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
- A sync worker ships data to **GCS** whenever connectivity allows, with retry
  logic for a flaky uplink
- **dbt** (on Spark/BigQuery) builds season-wide analytics marts from the
  synced data
- **Prometheus + Grafana** monitor the garage rig itself — ingest lag, disk,
  sync backlog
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
 │   S3 (raw sync)  ──▶  dbt / Spark  ──▶  season-wide marts (Redshift)          │
 └────────────────────────────────────────────────────────────────────────────────┘

 Observability (both sides): Prometheus ── Grafana ── Loki
 Provisioning: Terraform (nodes) + Helm (services), same chart at every circuit
```

## Tech stack

| Layer | Tools |
|---|---|
| Languages | Python, Go, SQL |
| Local storage / query | Parquet, DuckDB |
| Cloud data | Spark, dbt, GCS, BigQuery |
| Infra | Terraform, Helm, Kubernetes, GCP |
| Observability | Prometheus, Grafana, Loki |

## Repo structure

```
replay/          Python: session exploration + simulated live replay
ingest/          Go: telemetry ingest service (writes local Parquet)
query/           DuckDB-backed query API/CLI
helm/            Helm chart for the trackside stack
terraform/       Provisions a trackside node for any circuit
dbt/             Cloud-side transformation and marts
observability/   Prometheus / Grafana / Loki configs
docs/            Architecture notes and diagrams
```

## Getting started (current state)

Right now, only the data-exploration and replay pieces exist.

```bash
pip install fastf1 pandas pyarrow requests

# Pull one session and inspect its shape (channels, sample rate, size)
python replay/explore_session.py

# Simulate a live feed from a historical session
python replay/replay_session.py --drivers VER HAM --speed 20 \
    --endpoint http://localhost:8080/ingest
```

The Go ingest service that `replay_session.py` posts to doesn't exist yet —
see the roadmap below.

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

## Roadmap

- [x] Stage 0 — Data exploration (FastF1 session shape, channels, sample rate), Replay engine (simulated live telemetry feed)
- [x] Stage 1 — Local ingest pipeline + multi-lap support (Go service → Parquet → DuckDB queries)
- [x] Stage 2 — Containerize + Helm chart
- [x] Stage 3 — Terraform provisioning for trackside nodes (AWS, one workspace per circuit)
- [ ] Stage 4 — Cloud sync worker + dbt marts
- [ ] Stage 5 — Observability (Prometheus, Grafana, Loki)
- [ ] Stage 6 — Resilience testing (kill the network, kill a pod, fill the disk)

## License

MIT