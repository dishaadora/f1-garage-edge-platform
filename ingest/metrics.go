package main

// Prometheus metrics for the ingest service.
//
// They answer the three questions an operator has about a trackside node:
//   - Is data arriving?          garage_ingest_events_total (by channel, result)
//   - Is it piling up in memory? garage_ingest_buffered_rows
//   - Is it reaching disk?       flush duration, files/rows written, flush errors
//
// They are served on a separate port (--metrics-port, default 9101) rather
// than on the ingest port: the ingest port is a NodePort reachable from
// outside the node, while the metrics port is only reachable inside the
// cluster, where Prometheus scrapes it.
//
// Labels are kept to a fixed, small set of values (known channels and a
// handful of rejection reasons). A rejected event's unknown "source" is
// never used as a label: every distinct label value becomes a new time
// series, so a client sending random sources could otherwise blow up
// Prometheus' memory.

import (
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

const (
	resultAccepted      = "accepted"
	resultBadRequest    = "bad_request"
	resultMissingSource = "missing_source"
	resultUnknownSource = "unknown_source"
	resultMissingDriver = "missing_driver"

	// channelUnknown labels rejections that happen before the channel is
	// known (unreadable body, missing or unknown source).
	channelUnknown = "unknown"
)

var (
	eventsTotal = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "garage_ingest_events_total",
		Help: "Events received, by channel and result (accepted, or why it was rejected).",
	}, []string{"channel", "result"})

	bufferedRows = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "garage_ingest_buffered_rows",
		Help: "Rows held in memory waiting for the next flush.",
	}, []string{"channel"})

	flushDuration = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "garage_ingest_flush_duration_seconds",
		Help: "Time to write one buffer to a Parquet file (write, fsync, rename).",
		// 1 ms to ~16 s: a healthy flush is milliseconds; seconds means a
		// slow or failing disk.
		Buckets: prometheus.ExponentialBuckets(0.001, 2, 15),
	}, []string{"channel"})

	flushedRows = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "garage_ingest_flushed_rows_total",
		Help: "Rows written to Parquet files.",
	}, []string{"channel"})

	filesWritten = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "garage_ingest_parquet_files_total",
		Help: "Parquet files written.",
	}, []string{"channel"})

	flushErrors = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "garage_ingest_flush_errors_total",
		Help: "Flushes that failed. The rows of a failed flush are lost (see dropped rows).",
	}, []string{"channel"})

	droppedRows = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "garage_ingest_dropped_rows_total",
		Help: "Rows lost because their flush failed.",
	}, []string{"channel"})

	lastFlush = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "garage_ingest_last_flush_timestamp_seconds",
		Help: "Unix time of the last successful flush.",
	}, []string{"channel"})

	ingestInfo = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "garage_ingest_info",
		Help: "Always 1; labels identify the session this ingest process serves.",
	}, []string{"session"})
)

// initMetrics creates the per-channel series up front at zero. Without
// this a series only appears after its first event, so dashboards show
// "No data" instead of 0 and rate() has nothing to compare against.
func initMetrics(sessionID string) {
	ingestInfo.WithLabelValues(sessionID).Set(1)
	for channel := range knownChannels {
		eventsTotal.WithLabelValues(channel, resultAccepted)
		eventsTotal.WithLabelValues(channel, resultBadRequest)
		flushedRows.WithLabelValues(channel)
		filesWritten.WithLabelValues(channel)
		flushErrors.WithLabelValues(channel)
		droppedRows.WithLabelValues(channel)
	}
	for _, result := range []string{resultBadRequest, resultMissingSource, resultUnknownSource} {
		eventsTotal.WithLabelValues(channelUnknown, result)
	}
	eventsTotal.WithLabelValues(lapsChannel, resultMissingDriver)
}
