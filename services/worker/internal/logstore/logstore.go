// Package logstore copies the worker's log records into Postgres (reelplane.logs, through
// reelplane.write_logs; migration 0012), next to the usual stdout output, so operators and
// on-call tooling can search them by time, level, job, video or request.
//
// Records are buffered and written in batches. While the database is unreachable they stay
// buffered (up to a cap, oldest dropped first) and are written with their original timestamps
// once it is back, so an outage's own logs arrive after it.
package logstore

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Entry is one row of reelplane.logs, as write_logs expects it.
type Entry struct {
	TS        time.Time      `json:"ts"`
	Level     string         `json:"level"`
	Service   string         `json:"service"`
	Message   string         `json:"message"`
	RequestID string         `json:"request_id,omitempty"`
	ProjectID string         `json:"project_id,omitempty"`
	VideoID   string         `json:"video_id,omitempty"`
	JobID     string         `json:"job_id,omitempty"`
	Attrs     map[string]any `json:"attrs,omitempty"`
}

// Writer stores a batch of entries.
type Writer interface {
	WriteLogs(ctx context.Context, entries []Entry) error
}

// PoolWriter writes through reelplane.write_logs on the worker's pool.
type PoolWriter struct{ Pool *pgxpool.Pool }

// WriteLogs implements Writer.
func (w PoolWriter) WriteLogs(ctx context.Context, entries []Entry) error {
	raw, err := json.Marshal(entries)
	if err != nil {
		return fmt.Errorf("encode log entries: %w", err)
	}
	if _, err := w.Pool.Exec(ctx, "select reelplane.write_logs($1::jsonb)", string(raw)); err != nil {
		return fmt.Errorf("write logs: %w", err)
	}
	return nil
}

// Options configures a Store. Zero values take the defaults.
type Options struct {
	// Service names the emitter in the service column (default "worker").
	Service string
	// FlushEvery is how often buffered entries are written (default 2 s).
	FlushEvery time.Duration
	// MaxBuffered caps entries held while the database is unreachable (default 5,000).
	MaxBuffered int
	// OnError reports a failed write (e.g. to a stdout-only logger), at most once per
	// ReportEvery (default 1 min) while failures last. It must not log through this store.
	OnError     func(error)
	ReportEvery time.Duration
}

const (
	// batchSize matches write_logs' per-call limit.
	batchSize        = 500
	defaultFlush     = 2 * time.Second
	defaultMaxBuffer = 5000
	defaultReport    = time.Minute
	flushTimeout     = 10 * time.Second
	maxStringLength  = 1000
)

// Store buffers entries and writes them in batches. Use Handler to feed it from slog, and run
// Run in a goroutine.
type Store struct {
	writer Writer
	opts   Options
	wake   chan struct{}

	mu      sync.Mutex
	buf     []Entry
	dropped int
}

// New returns a Store writing to w.
func New(w Writer, opts Options) *Store {
	if opts.Service == "" {
		opts.Service = "worker"
	}
	if opts.FlushEvery <= 0 {
		opts.FlushEvery = defaultFlush
	}
	if opts.MaxBuffered <= 0 {
		opts.MaxBuffered = defaultMaxBuffer
	}
	if opts.OnError == nil {
		opts.OnError = func(error) {}
	}
	if opts.ReportEvery <= 0 {
		opts.ReportEvery = defaultReport
	}
	return &Store{writer: w, opts: opts, wake: make(chan struct{}, 1)}
}

func (s *Store) add(e Entry) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buf = append(s.buf, e)
	s.trimLocked()
	if len(s.buf) >= batchSize {
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
}

// trimLocked drops the oldest entries beyond the cap, counting them.
func (s *Store) trimLocked() {
	if over := len(s.buf) - s.opts.MaxBuffered; over > 0 {
		s.buf = append([]Entry(nil), s.buf[over:]...)
		s.dropped += over
	}
}

// Buffered returns how many entries wait to be written, and how many were dropped so far.
func (s *Store) Buffered() (waiting, dropped int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.buf), s.dropped
}

// Flush writes everything buffered, a batch at a time. On failure the unwritten entries are
// kept (oldest dropped beyond the cap) for the next attempt.
func (s *Store) Flush(ctx context.Context) error {
	for {
		s.mu.Lock()
		n := min(len(s.buf), batchSize)
		batch := append([]Entry(nil), s.buf[:n]...)
		s.buf = s.buf[n:]
		s.mu.Unlock()
		if n == 0 {
			return nil
		}
		if err := s.writer.WriteLogs(ctx, batch); err != nil {
			s.mu.Lock()
			s.buf = append(batch, s.buf...)
			s.trimLocked()
			s.mu.Unlock()
			return err
		}
	}
}

// Run flushes every FlushEvery (sooner when a full batch is waiting) until ctx ends, then
// makes one last attempt with a short deadline of its own.
func (s *Store) Run(ctx context.Context) {
	ticker := time.NewTicker(s.opts.FlushEvery)
	defer ticker.Stop()
	var lastReport time.Time
	for {
		select {
		case <-ctx.Done():
			final, cancel := context.WithTimeout(context.Background(), flushTimeout)
			err := s.Flush(final)
			cancel()
			if err != nil {
				s.opts.OnError(err)
			}
			return
		case <-ticker.C:
		case <-s.wake:
		}
		write, cancel := context.WithTimeout(ctx, flushTimeout)
		err := s.Flush(write)
		cancel()
		if err != nil && ctx.Err() == nil && time.Since(lastReport) >= s.opts.ReportEvery {
			lastReport = time.Now()
			s.opts.OnError(err)
		}
	}
}

// Handler returns a slog.Handler that passes every record to next and copies records at or
// above minLevel into the store.
func (s *Store) Handler(next slog.Handler, minLevel slog.Level) slog.Handler {
	return &handler{next: next, store: s, min: minLevel}
}

type handler struct {
	next  slog.Handler
	store *Store
	min   slog.Level
	attrs []slog.Attr
	group string
}

func (h *handler) Enabled(ctx context.Context, level slog.Level) bool {
	return level >= h.min || h.next.Enabled(ctx, level)
}

func (h *handler) Handle(ctx context.Context, record slog.Record) error {
	var err error
	if h.next.Enabled(ctx, record.Level) {
		err = h.next.Handle(ctx, record)
	}
	if record.Level >= h.min {
		h.store.add(h.entry(record))
	}
	return err
}

func (h *handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	clone := *h
	clone.next = h.next.WithAttrs(attrs)
	clone.attrs = append(append([]slog.Attr(nil), h.attrs...), prefixed(h.group, attrs)...)
	return &clone
}

func (h *handler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	clone := *h
	clone.next = h.next.WithGroup(name)
	clone.group = h.group + name + "."
	return &clone
}

func prefixed(group string, attrs []slog.Attr) []slog.Attr {
	if group == "" {
		return attrs
	}
	out := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		out[i] = slog.Attr{Key: group + a.Key, Value: a.Value}
	}
	return out
}

func (h *handler) entry(record slog.Record) Entry {
	e := Entry{
		TS:      record.Time,
		Level:   levelName(record.Level),
		Service: h.store.opts.Service,
		Message: truncate(record.Message),
		Attrs:   map[string]any{},
	}
	if e.TS.IsZero() {
		e.TS = time.Now()
	}
	for _, a := range h.attrs {
		e.set(a.Key, a.Value)
	}
	record.Attrs(func(a slog.Attr) bool {
		e.set(h.group+a.Key, a.Value)
		return true
	})
	if len(e.Attrs) == 0 {
		e.Attrs = nil
	}
	return e
}

// set puts an attribute in its column (the correlation ids; "service") or in Attrs, flattening
// groups into dotted keys.
func (e *Entry) set(key string, value slog.Value) {
	value = value.Resolve()
	if value.Kind() == slog.KindGroup {
		for _, a := range value.Group() {
			e.set(key+"."+a.Key, a.Value)
		}
		return
	}
	if value.Kind() == slog.KindString {
		switch key {
		case "request_id":
			e.RequestID = value.String()
			return
		case "project_id":
			e.ProjectID = value.String()
			return
		case "video_id":
			e.VideoID = value.String()
			return
		case "job_id":
			e.JobID = value.String()
			return
		case "service":
			e.Service = value.String()
			return
		}
	}
	if key != "" {
		e.Attrs[key] = plain(value)
	}
}

// plain converts a value to something JSON keeps meaningfully: durations as "1.5s", errors as
// their message, long strings trimmed.
func plain(value slog.Value) any {
	switch value.Kind() {
	case slog.KindString:
		return truncate(value.String())
	case slog.KindInt64:
		return value.Int64()
	case slog.KindUint64:
		return value.Uint64()
	case slog.KindFloat64:
		return value.Float64()
	case slog.KindBool:
		return value.Bool()
	case slog.KindDuration:
		return value.Duration().String()
	case slog.KindTime:
		return value.Time().UTC().Format(time.RFC3339Nano)
	}
	v := value.Any()
	if err, ok := v.(error); ok {
		return truncate(err.Error())
	}
	if raw, err := json.Marshal(v); err == nil && len(raw) <= maxStringLength {
		return json.RawMessage(raw)
	}
	return truncate(fmt.Sprint(v))
}

func levelName(level slog.Level) string {
	switch {
	case level >= slog.LevelError:
		return "error"
	case level >= slog.LevelWarn:
		return "warn"
	case level >= slog.LevelInfo:
		return "info"
	default:
		return "debug"
	}
}

func truncate(s string) string {
	if len(s) <= maxStringLength {
		return s
	}
	cut := maxStringLength
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return strings.ToValidUTF8(s[:cut], "")
}
