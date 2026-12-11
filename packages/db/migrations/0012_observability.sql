-- Observability: a structured log store, metric views, and `oncall_reader`, a read-only role
-- for operators and on-call tooling (such as an investigating agent).
--
--   * reelplane.logs: JSON log entries from the API and the worker, with correlation ids
--     (request, project, video, job). Written in batches through write_logs(), which caps every
--     field, so a bad entry is trimmed instead of failing its whole batch. Kept 7 days and at
--     most ~200k rows (prune_logs(), run by the worker's housekeeping and the daily cron).
--   * Schema `oncall`: views over an allowlist of tables and columns, plus metric views.
--     `oncall_reader` can use this schema and nothing else: no `reelplane` schema, so no API key
--     hashes, webhook secrets, upload tokens, viewer ids or auth tables, and no writes.

-- ---------------------------------------------------------------------------
-- The log store
-- ---------------------------------------------------------------------------
create table reelplane.logs (
  id          bigint generated always as identity primary key,
  -- When it happened (the writer's clock; a worker may flush entries after an outage).
  ts          timestamptz not null,
  received_at timestamptz not null default now(),
  level       text not null check (level in ('debug', 'info', 'warn', 'error')),
  service     text not null check (service ~ '^[a-z][a-z0-9-]{0,31}$'),
  message     text not null check (length(message) <= 500),
  request_id  text check (length(request_id) <= 64),
  -- No foreign keys: a log entry outlives the rows it mentions, and a bad id mustn't lose it.
  project_id  uuid,
  video_id    uuid,
  job_id      uuid,
  attrs       jsonb not null default '{}'
              check (jsonb_typeof(attrs) = 'object' and pg_column_size(attrs) <= 4096)
);
create index logs_ts_idx on reelplane.logs (ts);
create index logs_request_idx on reelplane.logs (request_id) where request_id is not null;
create index logs_video_idx on reelplane.logs (video_id, ts) where video_id is not null;
create index logs_job_idx on reelplane.logs (job_id, ts) where job_id is not null;
-- Writers go through write_logs(); readers through oncall.logs. No direct access.
alter table reelplane.logs enable row level security;

create function reelplane.try_uuid(p text) returns uuid
  language plpgsql immutable
  as $$
begin
  return p::uuid;
exception when others then
  return null;
end
$$;

create function reelplane.try_timestamptz(p text) returns timestamptz
  language plpgsql stable
  as $$
begin
  return p::timestamptz;
exception when others then
  return null;
end
$$;

-- Inserts a JSON array of entries (at most 500 per call; the rest are ignored) and returns how
-- many were written. Fields: ts, level, service, message, request_id, project_id, video_id,
-- job_id, attrs. Every field is trimmed or defaulted rather than rejected: a timestamp more
-- than a day old or in the future becomes now(), an unknown level becomes 'info', a bad id
-- becomes null, and attrs over 4 KB become {"truncated": true}.
create function reelplane.write_logs(p_entries jsonb) returns integer
  language plpgsql
  security definer
  set search_path = reelplane, pg_temp
  as $$
declare
  written integer;
begin
  if jsonb_typeof(p_entries) is distinct from 'array' then
    raise exception 'write_logs expects a JSON array' using errcode = 'invalid_parameter_value';
  end if;
  insert into reelplane.logs (ts, level, service, message, request_id, project_id, video_id, job_id, attrs)
  select
    coalesce(
      (select t from (select reelplane.try_timestamptz(e->>'ts') as t) parsed
        where t between now() - interval '1 day' and now() + interval '1 minute'),
      now()),
    case when e->>'level' in ('debug', 'info', 'warn', 'error') then e->>'level' else 'info' end,
    case when e->>'service' ~ '^[a-z][a-z0-9-]{0,31}$' then e->>'service' else 'unknown' end,
    left(coalesce(e->>'message', ''), 500),
    left(e->>'request_id', 64),
    reelplane.try_uuid(e->>'project_id'),
    reelplane.try_uuid(e->>'video_id'),
    reelplane.try_uuid(e->>'job_id'),
    case
      when jsonb_typeof(e->'attrs') is distinct from 'object' then '{}'::jsonb
      when pg_column_size(e->'attrs') <= 4096 then e->'attrs'
      else jsonb_build_object('truncated', true)
    end
  from (select value as e from jsonb_array_elements(p_entries) limit 500) entries
  where jsonb_typeof(e) = 'object';
  get diagnostics written = row_count;
  return written;
end
$$;
revoke all on function reelplane.write_logs(jsonb) from public;
grant execute on function reelplane.write_logs(jsonb) to reelplane_api, reelplane_worker;

-- Deletes entries older than p_max_age, then the oldest beyond p_max_rows (ids only grow, so
-- "id <= newest - p_max_rows" keeps at most that many), p_batch rows per step so the
-- transaction stays short. Returns how many rows it deleted.
create function reelplane.prune_logs(
  p_max_age interval default interval '7 days',
  p_max_rows bigint default 200000,
  p_batch integer default 10000
) returns integer
  language plpgsql
  security definer
  set search_path = reelplane, pg_temp
  as $$
declare
  aged integer;
  over integer := 0;
  newest bigint;
begin
  delete from reelplane.logs
   where id in (select id from reelplane.logs where ts < now() - p_max_age order by ts limit p_batch);
  get diagnostics aged = row_count;
  select max(id) into newest from reelplane.logs;
  if newest is not null then
    delete from reelplane.logs
     where id in (select id from reelplane.logs where id <= newest - p_max_rows order by id limit p_batch);
    get diagnostics over = row_count;
  end if;
  return aged + over;
end
$$;
revoke all on function reelplane.prune_logs(interval, bigint, integer) from public;
grant execute on function reelplane.prune_logs(interval, bigint, integer) to reelplane_worker;

-- The metric views scan recent events by time.
create index video_events_created_brin on reelplane.video_events using brin (created_at);
create index playback_events_created_brin on reelplane.playback_events using brin (created_at);

-- ---------------------------------------------------------------------------
-- The read-only role
-- ---------------------------------------------------------------------------
-- Roles are cluster-wide, and parallel test runs migrate several databases at once, so this
-- changes only what isn't already set and retries if another migration touches the role at
-- the same moment ("tuple concurrently updated").
--
-- No login until an operator gives it a password (docs/LAUNCH-CHECKLIST.md). Applied at
-- login, as defence in depth: read-only transactions, short statements, few sessions.
do $$
declare
  wanted text[] := array[
    'default_transaction_read_only=on',
    'statement_timeout=5s',
    'idle_in_transaction_session_timeout=30s',
    'search_path=oncall'];
begin
  for attempt in 1..10 loop
    begin
      if not exists (select 1 from pg_roles where rolname = 'oncall_reader') then
        create role oncall_reader nologin connection limit 5;
      end if;
      if (select rolconnlimit from pg_roles where rolname = 'oncall_reader') <> 5 then
        alter role oncall_reader connection limit 5;
      end if;
      if not coalesce((select s.setconfig @> wanted
                         from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
                        where r.rolname = 'oncall_reader' and s.setdatabase = 0), false) then
        alter role oncall_reader set default_transaction_read_only = on;
        alter role oncall_reader set statement_timeout = '5s';
        alter role oncall_reader set idle_in_transaction_session_timeout = '30s';
        alter role oncall_reader set search_path = oncall;
      end if;
      return;
    exception when others then
      if attempt = 10 then
        raise;
      end if;
      perform pg_sleep(0.05 * attempt);
    end;
  end loop;
end
$$;

create schema oncall;
revoke all on schema oncall from public;
grant usage on schema oncall to oncall_reader;

-- The views below run with their owner's rights (the default, security_invoker = false), so
-- they read across projects without RLS. That is the point of an operator view; who may read
-- them is decided by the grants at the end of this file. Only the listed columns are exposed.

-- ---------------------------------------------------------------------------
-- Allowlisted tables and columns
-- ---------------------------------------------------------------------------
-- Not owner_id (an auth user id).
create view oncall.projects as
  select id, name, is_demo, allowed_origins, created_at, updated_at
    from reelplane.projects;

-- Not upload_token_hash, upload_id, source_key, original_filename (often personal),
-- creator_id (the developer's end-user id) or metadata. `title` is user-written: data, not
-- instructions.
create view oncall.videos as
  select id, project_id, title, status, failure_reason, content_type, size_bytes,
         declared_duration_ms, duration_ms, width, height, playback_prefix, is_showcase,
         hidden_at, views_count, likes_count, completions_count, upload_expires_at,
         created_at, updated_at, ready_at, deleted_at
    from reelplane.videos;

create view oncall.renditions as
  select video_id, project_id, name, width, height, bitrate_kbps, fps, codecs, created_at
    from reelplane.renditions;

create view oncall.video_events as
  select id, video_id, project_id, type, from_status, to_status, data, created_at
    from reelplane.video_events;

create view oncall.jobs as
  select id, video_id, project_id, kind, state, attempts, max_attempts, claims, run_after,
         lease_owner, lease_expires_at, heartbeat_at, progress, last_error, metrics,
         created_at, updated_at, started_at, finished_at
    from reelplane.jobs;

-- Not the URL (it may carry credentials) or the signing secret: only the host.
create view oncall.webhook_endpoints as
  select id, project_id,
         substring(url from '^https?://(?:[^@/?#]*@)?([^/:?#]+)') as host,
         events, enabled, created_at, updated_at
    from reelplane.webhook_endpoints;

-- Not the payload or the receiver's response body.
create view oncall.webhook_deliveries as
  select id, endpoint_id, project_id, event_type, event_id, state, attempts, next_attempt_at,
         last_status_code, last_error, last_attempt_at, last_duration_ms, created_at, delivered_at
    from reelplane.webhook_deliveries;

create view oncall.storage_garbage as
  select prefix, reason, not_before, attempts, last_error, created_at
    from reelplane.storage_garbage;

-- Not session_id (a viewer's pseudonymous id).
create view oncall.playback_events as
  select id, project_id, video_id, type, value_ms, data, created_at
    from reelplane.playback_events;

-- Last runs of the cleanup job ('cleanup') and the last worker heartbeat ('worker:seen').
create view oncall.maintenance as
  select task, last_run_at from reelplane.maintenance;

create view oncall.logs as
  select id, ts, received_at, level, service, message, request_id, project_id, video_id,
         job_id, attrs
    from reelplane.logs;

-- Today's (UTC) demo upload quota use: counts only, no user ids.
create view oncall.demo_quota_today as
  select project_id, count(*) as uploads, count(distinct user_id) as users
    from reelplane.demo_upload_quota
   where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
   group by project_id;

-- ---------------------------------------------------------------------------
-- Health right now (one row)
-- ---------------------------------------------------------------------------
create view oncall.health_now as
  select
    now() as at,
    (select count(*) from reelplane.jobs where state = 'queued') as jobs_queued,
    (select count(*) from reelplane.jobs where state = 'queued' and run_after <= now())
      as jobs_runnable,
    (select extract(epoch from now() - min(run_after))::integer
       from reelplane.jobs where state = 'queued' and run_after <= now())
      as oldest_runnable_job_age_s,
    (select count(*) from reelplane.jobs where state = 'running') as jobs_running,
    (select count(*) from reelplane.jobs where state = 'running' and lease_expires_at < now())
      as expired_leases,
    (select count(*) from reelplane.jobs where state = 'dead' and finished_at > now() - interval '1 hour')
      as jobs_dead_last_hour,
    (select extract(epoch from now() - last_run_at)::integer
       from reelplane.maintenance where task = 'worker:seen') as worker_seen_age_s,
    (select extract(epoch from now() - last_run_at)::integer
       from reelplane.maintenance where task = 'cleanup') as cleanup_age_s,
    (select count(*) from reelplane.webhook_deliveries where state = 'pending') as webhooks_pending,
    (select extract(epoch from now() - min(created_at))::integer
       from reelplane.webhook_deliveries where state = 'pending') as oldest_pending_webhook_age_s,
    (select count(*) from reelplane.storage_garbage where not_before <= now()) as storage_garbage_due,
    (select count(*) from reelplane.storage_garbage where attempts > 0) as storage_garbage_failing;

-- Connections by application and state (pg_stat_activity needs the owner's rights to see
-- other roles' sessions, so this is a SECURITY DEFINER function behind a view). No query text.
create function oncall.connection_stats()
  returns table (
    application_name text,
    state text,
    connections bigint,
    waiting_on_lock bigint,
    oldest_transaction_age_s integer,
    max_connections integer
  )
  language sql
  stable
  security definer
  set search_path = pg_catalog, pg_temp
  as $$
    select coalesce(nullif(a.application_name, ''), '(none)'),
           coalesce(a.state, '(unknown)'),
           count(*),
           count(*) filter (where a.wait_event_type = 'Lock'),
           extract(epoch from now() - min(a.xact_start))::integer,
           current_setting('max_connections')::integer
      from pg_stat_activity a
     where a.backend_type = 'client backend'
     group by 1, 2
     order by 3 desc
  $$;
revoke all on function oncall.connection_stats() from public;
grant execute on function oncall.connection_stats() to oncall_reader;

create view oncall.connections as select * from oncall.connection_stats();

-- ---------------------------------------------------------------------------
-- Metrics: 5-minute windows over the last 24 hours, every window present (zero when quiet,
-- because silence is a signal too).
-- ---------------------------------------------------------------------------
create view oncall.metrics_uploads_5m as
  with windows as (
    select generate_series(
             date_bin('5 minutes', now() - interval '24 hours', timestamptz '2000-01-01'),
             date_bin('5 minutes', now(), timestamptz '2000-01-01'),
             interval '5 minutes') as bucket
  ), counts as (
    select date_bin('5 minutes', created_at, timestamptz '2000-01-01') as bucket,
           count(*) filter (where type = 'video.created') as started,
           count(*) filter (where type = 'video.queued' and from_status = 'uploading') as completed,
           count(*) filter (where type = 'video.failed' and from_status = 'uploading') as rejected,
           count(*) filter (where type = 'video.ready') as published,
           count(*) filter (where type = 'video.failed' and from_status in ('queued', 'processing'))
             as processing_failed
      from reelplane.video_events
     where created_at >= now() - interval '24 hours 5 minutes'
     group by 1
  )
  select w.bucket,
         coalesce(c.started, 0) as uploads_started,
         coalesce(c.completed, 0) as uploads_completed,
         coalesce(c.rejected, 0) as uploads_rejected,
         -- Of the uploads that finished in this window, the share accepted.
         round(c.completed::numeric / nullif(c.completed + c.rejected, 0), 3) as upload_success_rate,
         coalesce(c.published, 0) as videos_published,
         coalesce(c.processing_failed, 0) as videos_failed_processing
    from windows w left join counts c using (bucket)
   order by w.bucket;

create view oncall.metrics_jobs_5m as
  with windows as (
    select generate_series(
             date_bin('5 minutes', now() - interval '24 hours', timestamptz '2000-01-01'),
             date_bin('5 minutes', now(), timestamptz '2000-01-01'),
             interval '5 minutes') as bucket
  ), events as (
    select date_bin('5 minutes', created_at, timestamptz '2000-01-01') as bucket,
           count(*) filter (where type = 'job.queued' and not data ? 'error') as queued,
           count(*) filter (where type = 'job.running') as claimed,
           count(*) filter (where type = 'job.queued' and data ? 'error') as retried,
           count(*) filter (where type = 'job.succeeded') as succeeded,
           count(*) filter (where type = 'job.dead') as dead
      from reelplane.video_events
     where created_at >= now() - interval '24 hours 5 minutes' and type like 'job.%'
     group by 1
  ), finished as (
    select date_bin('5 minutes', finished_at, timestamptz '2000-01-01') as bucket,
           percentile_cont(0.5) within group (order by (metrics->>'speedRealtime')::float8)
             as speed_p50,
           percentile_cont(0.95) within group (order by (metrics->>'totalMs')::float8)
             as total_ms_p95,
           percentile_cont(0.95) within group (order by extract(epoch from started_at - created_at))
             as wait_s_p95
      from reelplane.jobs
     where state = 'succeeded' and finished_at >= now() - interval '24 hours 5 minutes'
     group by 1
  )
  select w.bucket,
         coalesce(e.queued, 0) as jobs_queued,
         coalesce(e.claimed, 0) as jobs_claimed,
         coalesce(e.retried, 0) as jobs_retried,
         coalesce(e.succeeded, 0) as jobs_succeeded,
         coalesce(e.dead, 0) as jobs_dead,
         -- Seconds of video encoded per wall-clock second, all renditions together.
         round(f.speed_p50::numeric, 2) as transcode_speed_p50,
         round(f.total_ms_p95::numeric) as job_total_ms_p95,
         round(f.wait_s_p95::numeric, 1) as queue_wait_s_p95
    from windows w
    left join events e using (bucket)
    left join finished f using (bucket)
   order by w.bucket;

create view oncall.metrics_playback_5m as
  with windows as (
    select generate_series(
             date_bin('5 minutes', now() - interval '24 hours', timestamptz '2000-01-01'),
             date_bin('5 minutes', now(), timestamptz '2000-01-01'),
             interval '5 minutes') as bucket
  ), counts as (
    select date_bin('5 minutes', created_at, timestamptz '2000-01-01') as bucket,
           count(*) filter (where type = 'ttff') as views,
           percentile_cont(0.5) within group (order by value_ms) filter (where type = 'ttff')
             as ttff_p50,
           percentile_cont(0.95) within group (order by value_ms) filter (where type = 'ttff')
             as ttff_p95,
           count(*) filter (where type = 'rebuffer') as rebuffers,
           count(*) filter (where type = 'error') as errors
      from reelplane.playback_events
     where created_at >= now() - interval '24 hours 5 minutes'
     group by 1
  )
  select w.bucket,
         coalesce(c.views, 0) as views,
         round(c.ttff_p50::numeric) as ttff_p50_ms,
         round(c.ttff_p95::numeric) as ttff_p95_ms,
         coalesce(c.rebuffers, 0) as rebuffers,
         -- Rebuffers per view started in the window.
         round(c.rebuffers::numeric / nullif(c.views, 0), 3) as rebuffer_rate,
         coalesce(c.errors, 0) as playback_errors
    from windows w left join counts c using (bucket)
   order by w.bucket;

-- API requests per route, from the API's access log entries (message 'request').
create view oncall.metrics_requests_5m as
  select date_bin('5 minutes', ts, timestamptz '2000-01-01') as bucket,
         service,
         attrs->>'route' as route,
         count(*) as requests,
         count(*) filter (where (attrs->>'status')::integer between 400 and 499) as status_4xx,
         count(*) filter (where (attrs->>'status')::integer = 429) as status_429,
         count(*) filter (where (attrs->>'status')::integer >= 500) as status_5xx,
         round(percentile_cont(0.5) within group (order by (attrs->>'duration_ms')::float8)::numeric)
           as duration_p50_ms,
         round(percentile_cont(0.95) within group (order by (attrs->>'duration_ms')::float8)::numeric)
           as duration_p95_ms
    from reelplane.logs
   where message = 'request' and ts >= now() - interval '24 hours'
     and attrs->>'status' ~ '^[0-9]{3}$' and attrs->>'duration_ms' ~ '^[0-9]+(\.[0-9]+)?$'
   group by 1, 2, 3
   order by 1, 2, 3;

-- Only the views in this schema; future views must be granted explicitly (an allowlist).
grant select on all tables in schema oncall to oncall_reader;
