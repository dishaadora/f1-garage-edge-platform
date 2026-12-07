// Command ingest is the trackside telemetry ingest service.
//
// It listens for HTTP POST events (sent by replay/replay_session.py, or by
// a real telemetry feed later), buffers them in memory per (session,
// channel), and periodically flushes each buffer to a local Parquet file.
// This is Stage 1: local ingest -> local Parquet, queryable by DuckDB.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/parquet-go/parquet-go"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// event is the on-disk / in-memory shape of one telemetry sample.
//
// Fields are pointers so a sample that's missing a channel (a real
// possibility -- sensors drop readings) serializes as Parquet "null"
// instead of a misleading zero value. This mirrors the row_to_event()
// null-handling on the Python side.
type event struct {
	Driver             string   `parquet:"driver"`
	Source             string   `parquet:"source"`
	LapNumber          *int64   `parquet:"lap_number,optional"`
	SessionTimeSeconds float64  `parquet:"session_time_seconds"`
	Speed              *float64 `parquet:"speed,optional"`
	Throttle           *float64 `parquet:"throttle,optional"`
	Brake              *bool    `parquet:"brake,optional"`
	RPM                *float64 `parquet:"rpm,optional"`
	NGear              *float64 `parquet:"n_gear,optional"`
	DRS                *float64 `parquet:"drs,optional"`
	IngestedAtUnixMs   int64    `parquet:"ingested_at_unix_ms"`
}

// lapEvent is one completed lap from the timing system: lap and sector
// times, tyre compound and age, stint, and pit timing. It has a different
// shape from telemetry (one row per lap, not ~4 rows per second), so it
// gets its own struct and its own "laps" folder rather than dozens of
// always-null columns bolted onto event.
//
// Every timing field is optional: lap 1 has no sector-1 time (standing
// start), in/out laps have pit times, and the timing feed sometimes drops
// a value entirely.
type lapEvent struct {
	Driver             string   `parquet:"driver"`
	Source             string   `parquet:"source"`
	Team               *string  `parquet:"team,optional"`
	LapNumber          *int64   `parquet:"lap_number,optional"`
	SessionTimeSeconds float64  `parquet:"session_time_seconds"`
	LapStartSeconds    *float64 `parquet:"lap_start_seconds,optional"`
	LapTimeSeconds     *float64 `parquet:"lap_time_seconds,optional"`
	Sector1Seconds     *float64 `parquet:"sector1_seconds,optional"`
	Sector2Seconds     *float64 `parquet:"sector2_seconds,optional"`
	Sector3Seconds     *float64 `parquet:"sector3_seconds,optional"`
	SpeedI1            *float64 `parquet:"speed_i1,optional"`
	SpeedI2            *float64 `parquet:"speed_i2,optional"`
	SpeedFL            *float64 `parquet:"speed_fl,optional"`
	SpeedST            *float64 `parquet:"speed_st,optional"`
	Compound           *string  `parquet:"compound,optional"`
	TyreLife           *int64   `parquet:"tyre_life,optional"`
	FreshTyre          *bool    `parquet:"fresh_tyre,optional"`
	Stint              *int64   `parquet:"stint,optional"`
	Position           *int64   `parquet:"position,optional"`
	PitInSeconds       *float64 `parquet:"pit_in_seconds,optional"`
	PitOutSeconds      *float64 `parquet:"pit_out_seconds,optional"`
	TrackStatus        *string  `parquet:"track_status,optional"`
	IsPersonalBest     *bool    `parquet:"is_personal_best,optional"`
	Deleted            *bool    `parquet:"deleted,optional"`
	IsAccurate         *bool    `parquet:"is_accurate,optional"`
	IngestedAtUnixMs   int64    `parquet:"ingested_at_unix_ms"`
}

// rawLapEvent is the JSON body for source "laps". Keys are snake_case and
// distinct from the telemetry keys, so Go's case-insensitive JSON matching
// can't confuse the two.
type rawLapEvent struct {
	Driver             string   `json:"driver"`
	Source             string   `json:"source"`
	Team               *string  `json:"team"`
	LapNumber          *int64   `json:"lap_number"`
	SessionTimeSeconds float64  `json:"session_time_seconds"`
	LapStartSeconds    *float64 `json:"lap_start_seconds"`
	LapTimeSeconds     *float64 `json:"lap_time_seconds"`
	Sector1Seconds     *float64 `json:"sector1_seconds"`
	Sector2Seconds     *float64 `json:"sector2_seconds"`
	Sector3Seconds     *float64 `json:"sector3_seconds"`
	SpeedI1            *float64 `json:"speed_i1"`
	SpeedI2            *float64 `json:"speed_i2"`
	SpeedFL            *float64 `json:"speed_fl"`
	SpeedST            *float64 `json:"speed_st"`
	Compound           *string  `json:"compound"`
	TyreLife           *int64   `json:"tyre_life"`
	FreshTyre          *bool    `json:"fresh_tyre"`
	Stint              *int64   `json:"stint"`
	Position           *int64   `json:"position"`
	PitInSeconds       *float64 `json:"pit_in_seconds"`
	PitOutSeconds      *float64 `json:"pit_out_seconds"`
	TrackStatus        *string  `json:"track_status"`
	IsPersonalBest     *bool    `json:"is_personal_best"`
	Deleted            *bool    `json:"deleted"`
	IsAccurate         *bool    `json:"is_accurate"`
}

// rawEvent mirrors the JSON body sent by row_to_event() in
// replay_session.py. Decoding into this first, then mapping into event,
// keeps "what the wire format looks like" separate from "what we store."
type rawEvent struct {
	Driver             string   `json:"driver"`
	Source             string   `json:"source"`
	LapNumber          *int64   `json:"lap_number"`
	SessionTimeSeconds float64  `json:"session_time_seconds"`
	Speed              *float64 `json:"Speed"`
	Throttle           *float64 `json:"Throttle"`
	Brake              *bool    `json:"Brake"`
	RPM                *float64 `json:"RPM"`
	NGear              *float64 `json:"nGear"`
	DRS                *float64 `json:"DRS"`
}

// knownChannels lists the only "source" values accepted. The source becomes
// a folder name on disk, so an unchecked value like "../x" could write
// outside the session folder, and endless made-up names would each get
// their own buffer and folder. A new channel must be added here.
var knownChannels = map[string]bool{
	"car_data":  true,
	"pos_data":  true,
	lapsChannel: true,
}

// lapsChannel is stored with the lapEvent schema; every other known
// channel uses the telemetry event schema.
const lapsChannel = "laps"

// maxEventBytes caps one request body. A real event is a few hundred
// bytes; the cap stops one oversized request from eating memory.
const maxEventBytes = 64 << 10

// buffer holds not-yet-flushed rows for one channel (e.g. "car_data"),
// guarded by its own mutex so channels can be written to concurrently
// without contending on a single global lock. It is generic so telemetry
// (event) and lap (lapEvent) rows share the same swap-then-write logic.
type buffer[T any] struct {
	mu   sync.Mutex
	rows []T
	// size reports len(rows) as garage_ingest_buffered_rows. Updated
	// under mu so it can never disagree with the buffer itself.
	size prometheus.Gauge
}

func newBuffer[T any](channel string) *buffer[T] {
	return &buffer[T]{size: bufferedRows.WithLabelValues(channel)}
}

func (b *buffer[T]) add(row T) {
	b.mu.Lock()
	b.rows = append(b.rows, row)
	b.size.Set(float64(len(b.rows)))
	b.mu.Unlock()
}

// take swaps the buffered rows out under the lock and returns them, so
// the slow Parquet write happens without blocking new events.
func (b *buffer[T]) take() []T {
	b.mu.Lock()
	defer b.mu.Unlock()
	rows := b.rows
	b.rows = nil
	b.size.Set(0)
	return rows
}

// server holds all buffers for the current session. Telemetry buffers
// are keyed by channel (the "source" field: "car_data", "pos_data");
// laps have a single buffer of their own because their schema differs.
// This is the "partitioned by session and channel" structure: session
// is the server's own identity (one ingest process = one session), and
// channel is the folder name.
type server struct {
	sessionID string
	dataDir   string

	buffersMu sync.Mutex
	buffers   map[string]*buffer[event]

	laps *buffer[lapEvent]
}

func newServer(sessionID, dataDir string) *server {
	return &server{
		sessionID: sessionID,
		dataDir:   dataDir,
		buffers:   make(map[string]*buffer[event]),
		laps:      newBuffer[lapEvent](lapsChannel),
	}
}

func (s *server) bufferFor(channel string) *buffer[event] {
	s.buffersMu.Lock()
	defer s.buffersMu.Unlock()
	b, ok := s.buffers[channel]
	if !ok {
		b = newBuffer[event](channel)
		s.buffers[channel] = b
	}
	return b
}

func (s *server) handleIngest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Read the body once, peek at "source", then decode into the struct
	// for that channel's schema.
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxEventBytes))
	if err != nil {
		log.Printf("ingest: rejecting unreadable or oversized body: %v", err)
		eventsTotal.WithLabelValues(channelUnknown, resultBadRequest).Inc()
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	var head struct {
		Source string `json:"source"`
	}
	if err := json.Unmarshal(body, &head); err != nil {
		// A malformed event is logged and rejected, but must not take
		// down the service -- the same "fail soft" principle as the
		// replay script's own send_event().
		log.Printf("ingest: rejecting malformed event: %v", err)
		eventsTotal.WithLabelValues(channelUnknown, resultBadRequest).Inc()
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}

	if head.Source == "" {
		eventsTotal.WithLabelValues(channelUnknown, resultMissingSource).Inc()
		http.Error(w, "missing source", http.StatusBadRequest)
		return
	}
	if !knownChannels[head.Source] {
		log.Printf("ingest: rejecting unknown source %.64q", head.Source)
		eventsTotal.WithLabelValues(channelUnknown, resultUnknownSource).Inc()
		http.Error(w, "unknown source", http.StatusBadRequest)
		return
	}

	if head.Source == lapsChannel {
		s.ingestLap(w, body)
		return
	}

	var raw rawEvent
	if err := json.Unmarshal(body, &raw); err != nil {
		log.Printf("ingest: rejecting malformed %s event: %v", head.Source, err)
		eventsTotal.WithLabelValues(head.Source, resultBadRequest).Inc()
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}

	e := event{
		Driver:             raw.Driver,
		Source:             raw.Source,
		LapNumber:          raw.LapNumber,
		SessionTimeSeconds: raw.SessionTimeSeconds,
		Speed:              raw.Speed,
		Throttle:           raw.Throttle,
		Brake:              raw.Brake,
		RPM:                raw.RPM,
		NGear:              raw.NGear,
		DRS:                raw.DRS,
		IngestedAtUnixMs:   time.Now().UnixMilli(),
	}

	s.bufferFor(raw.Source).add(e)
	eventsTotal.WithLabelValues(raw.Source, resultAccepted).Inc()
	w.WriteHeader(http.StatusAccepted)
}

func (s *server) ingestLap(w http.ResponseWriter, body []byte) {
	var raw rawLapEvent
	if err := json.Unmarshal(body, &raw); err != nil {
		log.Printf("ingest: rejecting malformed laps event: %v", err)
		eventsTotal.WithLabelValues(lapsChannel, resultBadRequest).Inc()
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if raw.Driver == "" {
		eventsTotal.WithLabelValues(lapsChannel, resultMissingDriver).Inc()
		http.Error(w, "missing driver", http.StatusBadRequest)
		return
	}

	s.laps.add(lapEvent{
		Driver:             raw.Driver,
		Source:             raw.Source,
		Team:               raw.Team,
		LapNumber:          raw.LapNumber,
		SessionTimeSeconds: raw.SessionTimeSeconds,
		LapStartSeconds:    raw.LapStartSeconds,
		LapTimeSeconds:     raw.LapTimeSeconds,
		Sector1Seconds:     raw.Sector1Seconds,
		Sector2Seconds:     raw.Sector2Seconds,
		Sector3Seconds:     raw.Sector3Seconds,
		SpeedI1:            raw.SpeedI1,
		SpeedI2:            raw.SpeedI2,
		SpeedFL:            raw.SpeedFL,
		SpeedST:            raw.SpeedST,
		Compound:           raw.Compound,
		TyreLife:           raw.TyreLife,
		FreshTyre:          raw.FreshTyre,
		Stint:              raw.Stint,
		Position:           raw.Position,
		PitInSeconds:       raw.PitInSeconds,
		PitOutSeconds:      raw.PitOutSeconds,
		TrackStatus:        raw.TrackStatus,
		IsPersonalBest:     raw.IsPersonalBest,
		Deleted:            raw.Deleted,
		IsAccurate:         raw.IsAccurate,
		IngestedAtUnixMs:   time.Now().UnixMilli(),
	})
	eventsTotal.WithLabelValues(lapsChannel, resultAccepted).Inc()
	w.WriteHeader(http.StatusAccepted)
}

// flushAll writes every channel's buffered rows to a new Parquet file
// and clears the buffer. Called on a timer and once more on shutdown so
// the last partial buffer isn't silently dropped.
func (s *server) flushAll() {
	s.buffersMu.Lock()
	channels := make([]string, 0, len(s.buffers))
	for ch := range s.buffers {
		channels = append(channels, ch)
	}
	s.buffersMu.Unlock()

	for _, channel := range channels {
		flushRows(s, channel, s.bufferFor(channel).take())
	}
	flushRows(s, lapsChannel, s.laps.take())
}

// writeParquetFile writes to a temporary name, then renames it into place.
// The rename is atomic on the node's Linux filesystem and ".tmp" does not
// match the query service's *.parquet glob, so readers never see a
// half-written file, even if this process dies mid-write.
func writeParquetFile[T any](filename string, rows []T) (err error) {
	tmp := filename + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			f.Close() // harmless if already closed
			os.Remove(tmp)
		}
	}()

	writer := parquet.NewGenericWriter[T](f)
	if _, err = writer.Write(rows); err != nil {
		return err
	}
	if err = writer.Close(); err != nil {
		return err
	}
	// Flush to disk before the rename makes the file visible.
	if err = f.Sync(); err != nil {
		return err
	}
	// Must be closed before renaming: Windows can't rename an open file.
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, filename)
}

// flushRows writes rows already taken from a buffer (see buffer.take) to a
// new Parquet file under <data-dir>/<session>/<channel>/. A generic
// function rather than a method because Go methods can't have type
// parameters.
func flushRows[T any](s *server, channel string, toWrite []T) {
	if len(toWrite) == 0 {
		return
	}

	start := time.Now()
	dir := filepath.Join(s.dataDir, s.sessionID, channel)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Printf("flush: could not create dir %s: %v", dir, err)
		flushFailed(channel, len(toWrite))
		return
	}

	filename := filepath.Join(dir, fmt.Sprintf("%d.parquet", time.Now().UnixNano()))
	if err := writeParquetFile(filename, toWrite); err != nil {
		log.Printf("flush: write failed for %s: %v", filename, err)
		flushFailed(channel, len(toWrite))
		return
	}

	flushDuration.WithLabelValues(channel).Observe(time.Since(start).Seconds())
	filesWritten.WithLabelValues(channel).Inc()
	flushedRows.WithLabelValues(channel).Add(float64(len(toWrite)))
	lastFlush.WithLabelValues(channel).SetToCurrentTime()
	log.Printf("flush: wrote %d events to %s", len(toWrite), filename)
}

// flushFailed records a failed flush. The rows are not retried: they were
// already taken out of the buffer. The dropped-rows counter makes that
// loss visible instead of silent.
func flushFailed(channel string, rows int) {
	flushErrors.WithLabelValues(channel).Inc()
	droppedRows.WithLabelValues(channel).Add(float64(rows))
}

func main() {
	port := flag.Int("port", 8080, "HTTP port to listen on")
	sessionID := flag.String("session-id", "", "identifier for this session, e.g. 2024-monza-R (required)")
	dataDir := flag.String("data-dir", "./data", "root directory for Parquet output")
	flushInterval := flag.Duration("flush-interval", 10*time.Second, "how often to flush buffered events to disk")
	metricsPort := flag.Int("metrics-port", 9101, "port for Prometheus /metrics (0 disables)")
	flag.Parse()

	if *sessionID == "" {
		log.Fatal("ingest: --session-id is required (e.g. --session-id 2024-monza-R)")
	}

	srv := newServer(*sessionID, *dataDir)
	initMetrics(*sessionID)

	// Metrics on their own port: see metrics.go for why.
	if *metricsPort != 0 {
		metricsMux := http.NewServeMux()
		metricsMux.Handle("/metrics", promhttp.Handler())
		go func() {
			addr := fmt.Sprintf(":%d", *metricsPort)
			log.Printf("ingest: metrics on %s/metrics", addr)
			if err := http.ListenAndServe(addr, metricsMux); err != nil {
				log.Printf("ingest: metrics server stopped: %v", err)
			}
		}()
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/ingest", srv.handleIngest)

	httpServer := &http.Server{
		Addr:    fmt.Sprintf(":%d", *port),
		Handler: mux,
	}

	// Flush on a fixed interval so data never sits unwritten (and
	// unqueryable) for longer than flushInterval.
	ticker := time.NewTicker(*flushInterval)
	go func() {
		for range ticker.C {
			srv.flushAll()
		}
	}()

	// Flush once more on shutdown (Ctrl+C / SIGTERM) so the last
	// partial buffer isn't lost -- important because a demo or a real
	// deploy will get killed mid-buffer far more often than it will
	// exit cleanly on its own.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		log.Println("ingest: shutting down, flushing remaining buffers...")
		ticker.Stop()
		srv.flushAll()
		os.Exit(0)
	}()

	log.Printf("ingest: listening on :%d, session=%s, data-dir=%s, flush-interval=%s",
		*port, *sessionID, *dataDir, *flushInterval)
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("ingest: server error: %v", err)
	}
}
