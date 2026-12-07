{{/*
Prometheus scrape config. A named template so the Deployment can put a
checksum of it in an annotation: a config change on helm upgrade then
restarts Prometheus to load it.
*/}}
{{- define "garage-stack.prometheusConfig" -}}
{{- $o := .Values.observability -}}
global:
  scrape_interval: {{ $o.prometheus.scrapeInterval }}
  evaluation_interval: {{ $o.prometheus.scrapeInterval }}
rule_files:
  - /etc/prometheus/alerts.yml
# Static targets (the Services this chart creates) rather than
# Kubernetes service discovery: discovery needs extra RBAC
# permissions, and on a one-node, fixed-shape stack the targets
# never change.
scrape_configs:
  - job_name: ingest
    static_configs:
      - targets: ["{{ .Release.Name }}-ingest-metrics:{{ .Values.ingest.metricsPort }}"]
        labels: {session: "{{ .Values.session.id }}"}
  - job_name: query
    static_configs:
      - targets: ["{{ .Release.Name }}-query-metrics:{{ .Values.query.metricsPort }}"]
        labels: {session: "{{ .Values.session.id }}"}
  {{- if .Values.sync.enabled }}
  - job_name: sync
    static_configs:
      - targets: ["{{ .Release.Name }}-sync-metrics:{{ .Values.sync.metricsPort }}"]
        labels: {session: "{{ .Values.session.id }}"}
  {{- end }}
  # The monitoring stack watches itself too, so its own memory use is
  # visible (it has to fit on a 2 GB node).
  - job_name: prometheus
    static_configs:
      - targets: ["localhost:9090"]
  - job_name: loki
    static_configs:
      - targets: ["{{ .Release.Name }}-loki:3100"]
  - job_name: alloy
    static_configs:
      - targets: ["{{ .Release.Name }}-alloy:12345"]
  - job_name: grafana
    static_configs:
      - targets: ["{{ .Release.Name }}-grafana:3000"]
{{- end }}
