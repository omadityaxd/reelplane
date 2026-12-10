package queue_test

import (
	"context"
	"testing"
	"time"

	"github.com/omadityaxd/reelplane/services/worker/internal/queue"
	"github.com/omadityaxd/reelplane/services/worker/internal/testdb"
)

func TestPruneLogsDeletesEntriesPastRetention(t *testing.T) {
	ctx := context.Background()
	db := testdb.New(t, "reelplane_test_prune_logs")
	q := queue.New(db.Worker, "w", time.Minute, queue.Backoff{Base: time.Second, Max: time.Second})

	if _, err := db.Owner.Exec(ctx, `
		insert into reelplane.logs (ts, level, service, message)
		values (now() - interval '8 days', 'info', 'worker', 'old'),
		       (now(), 'info', 'worker', 'fresh')`); err != nil {
		t.Fatal(err)
	}
	deleted, err := q.PruneLogs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 1 {
		t.Fatalf("deleted %d, want 1", deleted)
	}
	var left string
	if err := db.Owner.QueryRow(ctx, `select string_agg(message, ',') from reelplane.logs`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != "fresh" {
		t.Fatalf("left %q, want only the fresh entry", left)
	}
}
