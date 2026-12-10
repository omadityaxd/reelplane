package logstore_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omadityaxd/reelplane/services/worker/internal/logstore"
	"github.com/omadityaxd/reelplane/services/worker/internal/testdb"
)

// fakeWriter records batches, or fails while failing is set.
type fakeWriter struct {
	mu      sync.Mutex
	failing bool
	written []logstore.Entry
}

func (f *fakeWriter) WriteLogs(_ context.Context, entries []logstore.Entry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failing {
		return errors.New("database unreachable")
	}
	f.written = append(f.written, entries...)
	return nil
}

func (f *fakeWriter) setFailing(v bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failing = v
}

func newLogger(t *testing.T, store *logstore.Store) (*slog.Logger, *bytes.Buffer) {
	t.Helper()
	var stdout bytes.Buffer
	next := slog.NewJSONHandler(&stdout, &slog.HandlerOptions{Level: slog.LevelDebug})
	return slog.New(store.Handler(next, slog.LevelInfo)), &stdout
}

func TestHandlerPutsCorrelationIDsInColumnsAndTheRestInAttrs(t *testing.T) {
	w := &fakeWriter{}
	store := logstore.New(w, logstore.Options{})
	log, stdout := newLogger(t, store)

	log.With("service", "worker", "worker_id", "w-1").
		With("job_id", "job-1", "video_id", "video-1", "project_id", "project-1").
		Warn("job failed, will retry", "error", errors.New("ffmpeg exited 1"), "retryIn", 10*time.Second,
			"attempt", 2, slog.Group("metrics", "speed", 1.5))
	log.Debug("noisy detail")

	if err := store.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(w.written) != 1 {
		t.Fatalf("stored %d entries, want 1 (debug stays out of the store)", len(w.written))
	}
	got := w.written[0]
	if got.Level != "warn" || got.Service != "worker" || got.Message != "job failed, will retry" {
		t.Fatalf("entry = %+v", got)
	}
	if got.JobID != "job-1" || got.VideoID != "video-1" || got.ProjectID != "project-1" {
		t.Fatalf("correlation ids not in their columns: %+v", got)
	}
	raw, _ := json.Marshal(got.Attrs)
	for _, want := range []string{`"error":"ffmpeg exited 1"`, `"retryIn":"10s"`, `"attempt":2`, `"metrics.speed":1.5`, `"worker_id":"w-1"`} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("attrs %s lack %s", raw, want)
		}
	}
	if strings.Contains(string(raw), "job-1") {
		t.Errorf("attrs repeat the job id: %s", raw)
	}
	// stdout still gets everything, debug included.
	if lines := strings.Count(stdout.String(), "\n"); lines != 2 {
		t.Errorf("stdout has %d lines, want 2", lines)
	}
}

func TestStoreKeepsEntriesThroughAnOutageAndDropsTheOldestBeyondItsCap(t *testing.T) {
	w := &fakeWriter{failing: true}
	store := logstore.New(w, logstore.Options{MaxBuffered: 3})
	log, _ := newLogger(t, store)

	for _, m := range []string{"one", "two", "three", "four"} {
		log.Info(m)
	}
	if err := store.Flush(context.Background()); err == nil {
		t.Fatal("flush succeeded while the database was down")
	}
	if waiting, dropped := store.Buffered(); waiting != 3 || dropped != 1 {
		t.Fatalf("buffered %d, dropped %d; want 3 and 1", waiting, dropped)
	}

	w.setFailing(false)
	if err := store.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	var messages []string
	for _, e := range w.written {
		messages = append(messages, e.Message)
	}
	if strings.Join(messages, ",") != "two,three,four" {
		t.Fatalf("written %v, want the newest three in order", messages)
	}
}

func TestRunFlushesOnItsOwnAndOnceMoreAtShutdown(t *testing.T) {
	w := &fakeWriter{}
	store := logstore.New(w, logstore.Options{FlushEvery: 10 * time.Millisecond})
	log, _ := newLogger(t, store)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { store.Run(ctx); close(done) }()

	log.Info("early")
	deadline := time.Now().Add(2 * time.Second)
	for {
		if waiting, _ := store.Buffered(); waiting == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Run never flushed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	log.Info("last words")
	cancel()
	<-done
	if n := len(w.written); n != 2 || w.written[1].Message != "last words" {
		t.Fatalf("written %+v, want both entries", w.written)
	}
}

func TestPoolWriterStoresRowsThroughWriteLogs(t *testing.T) {
	db := testdb.New(t, "reelplane_test_logstore")
	store := logstore.New(logstore.PoolWriter{Pool: db.Worker}, logstore.Options{})
	log, _ := newLogger(t, store)
	jobID := "0b9f4e57-25c3-4a8f-9a59-8c1f0d7f2a10"
	log.Error("job failed permanently", "job_id", jobID, "error", errors.New("no video stream"))

	if err := store.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	var level, message, errText string
	if err := db.Owner.QueryRow(context.Background(),
		`select level, message, attrs->>'error' from reelplane.logs where job_id = $1`, jobID,
	).Scan(&level, &message, &errText); err != nil {
		t.Fatal(err)
	}
	if level != "error" || message != "job failed permanently" || errText != "no video stream" {
		t.Fatalf("stored %q %q %q", level, message, errText)
	}
}
