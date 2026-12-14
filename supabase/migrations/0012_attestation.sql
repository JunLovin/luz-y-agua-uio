-- §7: reports carry whether the Edge Function verified a Firebase App Check token. Unattested
-- reports weigh 0.5 and only reach the map: crowd outages and learning count attested devices,
-- and a daily alarm (§5.6) fires when most reports arrive unattested.

alter table reports alter column weight set default 0.5;

create or replace function thresholds() returns jsonb
language sql
immutable
set search_path = ''
as $$
  select '{
    "accuracyBeforeMinutes": 10,
    "accuracyAfterMinutes": 30,
    "peakDistinctReports": 5,
    "trustStep": 0.02,
    "zoneBarrioStep": 0.1,
    "learnedWeight": 0.5,
    "lowDocumentShare": 0.3,
    "silentSourceHours": 72,
    "activeSourceDocuments": 3,
    "activeSourceWindowDays": 14,
    "crowdEntryMinutes": 20,
    "crowdExitMinutes": 30,
    "crowdStaleHours": 6,
    "maxReportsPerIpPerHour": 10,
    "lowAttestedShare": 0.5,
    "attestationMinReports": 10
  }'::jsonb
$$;

drop function submit_report(text, text, text, text, text);

/**
 * §7: stores one anonymous report. The IP and the nonce only exist here as HMACs with the
 * random salt of the day (created on first use), never in clear.
 */
create function submit_report(
  p_barrio_id text,
  p_service text,
  p_status text,
  p_nonce text,
  p_ip text,
  p_attested boolean default false
) returns text
language plpgsql
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'America/Guayaquil')::date;
  day_salt bytea;
  hits int;
begin
  if not exists (select 1 from public.barrios where id = p_barrio_id) then
    return 'unknown_barrio';
  end if;

  insert into public.daily_salts (day, salt) values (v_day, extensions.gen_random_bytes(32))
  on conflict do nothing;
  select salt into day_salt from public.daily_salts where day = v_day;

  insert into public.rate_limits as rl (ip_hash, window_start)
  values (
    encode(extensions.hmac(convert_to(p_ip, 'UTF8'), day_salt, 'sha256'), 'hex'),
    date_trunc('hour', now())
  )
  on conflict (ip_hash, window_start) do update set count = rl.count + 1
  returning count into hits;
  if hits > (public.thresholds() ->> 'maxReportsPerIpPerHour')::int then
    return 'rate_limited';
  end if;

  insert into public.reports (barrio_id, service, status, dedup_hash, salt_day, weight)
  values (
    p_barrio_id,
    p_service,
    p_status,
    encode(extensions.hmac(convert_to(p_nonce, 'UTF8'), day_salt, 'sha256'), 'hex'),
    v_day,
    case when p_attested then 1 else 0.5 end
  );
  return 'ok';
end;
$$;
revoke execute on function submit_report(text, text, text, text, text, boolean) from public, anon, authenticated;

/**
 * Attested devices per barrio and service since `p_since`: a device counts when any of its
 * reports in the window passed App Check, with its latest status, attested or not. So a phone
 * whose App Check failed on "volvió la luz" stops counting as out if it reported attested in
 * the same window; otherwise the 6-hour stale rule closes the episode. Devices are counted per
 * salt day and the larger day wins (0009).
 */
create or replace function crowd_devices(p_since timestamptz)
returns table (barrio_id text, service text, out_devices real, restored_devices real)
language sql
stable
set search_path = ''
as $$
  with latest as (
    select distinct on (r.barrio_id, r.service, r.salt_day, r.dedup_hash)
      r.barrio_id, r.service, r.salt_day, r.status,
      bool_or(r.weight = 1) over (partition by r.barrio_id, r.service, r.salt_day, r.dedup_hash) as attested
    from public.reports r
    where r.received_at > p_since
    order by r.barrio_id, r.service, r.salt_day, r.dedup_hash, r.received_at desc, r.id desc
  ),
  per_day as (
    select l.barrio_id, l.service,
      count(*) filter (where l.status = 'out') as out_devices,
      count(*) filter (where l.status = 'restored') as restored_devices
    from latest l
    where l.attested
    group by l.barrio_id, l.service, l.salt_day
  )
  select p.barrio_id, p.service, max(p.out_devices)::real, max(p.restored_devices)::real
  from per_day p
  group by p.barrio_id, p.service
$$;

create or replace function report_peaks(p_service text, p_starts_at timestamptz)
returns table (barrio_id text, reports bigint)
language sql
stable
set search_path = ''
as $$
  select per_day.barrio_id, max(per_day.devices)
  from (
    select r.barrio_id, r.salt_day, count(distinct r.dedup_hash) as devices
    from public.reports r, public.thresholds() t
    where r.service = p_service
      and r.status = 'out'
      and r.weight = 1
      and r.received_at >= p_starts_at - make_interval(mins => (t ->> 'accuracyBeforeMinutes')::int)
      and r.received_at <= p_starts_at + make_interval(mins => (t ->> 'accuracyAfterMinutes')::int)
    group by r.barrio_id, r.salt_day
  ) per_day
  group by per_day.barrio_id
$$;

/**
 * §5.4 and §5.5: for each high scheduled outage whose window has closed, compare it with
 * neighbor reports, nudge the source's trust and learn which barrios a zone really covers.
 */
create or replace function evaluate_outages() returns int
language plpgsql
set search_path = ''
as $$
declare
  t jsonb := public.thresholds();
  peak_size int := (t ->> 'peakDistinctReports')::int;
  o record;
  confirmed_peak boolean;
  silent boolean;
  had_history boolean;
  evaluated int := 0;
begin
  for o in
    select x.id, x.service, x.zone_id, x.barrio_ids, x.starts_at, d.source_id
    from public.outages x
    join public.source_documents d on d.id = x.source_document_id
    where x.kind = 'scheduled'
      and x.tier = 'high'
      and x.evaluated_at is null
      and x.starts_at + make_interval(mins => (t ->> 'accuracyAfterMinutes')::int) < now()
    for update of x skip locked
  loop
    select coalesce(bool_or(p.reports >= peak_size), false)
    into confirmed_peak
    from public.report_peaks(o.service, o.starts_at) p
    where p.barrio_id = any(o.barrio_ids);

    -- Any report breaks the silence, attested or not: a failed App Check never lowers trust.
    select not exists (
      select 1 from public.reports r
      where r.barrio_id = any(o.barrio_ids)
        and r.service = o.service
        and r.status = 'out'
        and r.received_at >= o.starts_at - make_interval(mins => (t ->> 'accuracyBeforeMinutes')::int)
        and r.received_at <= o.starts_at + make_interval(mins => (t ->> 'accuracyAfterMinutes')::int)
    ) into silent;

    -- Reports from before the window stand in for "people here use the app": one day with enough
    -- distinct devices, so a single person reporting on many days does not count as many.
    select exists (
      select 1 from public.reports h
      where h.barrio_id = any(o.barrio_ids)
        and h.service = o.service
        and h.weight = 1
        and h.received_at < o.starts_at - make_interval(mins => (t ->> 'accuracyBeforeMinutes')::int)
      group by h.barrio_id, h.salt_day
      having count(distinct h.dedup_hash) >= peak_size
    ) into had_history;

    if confirmed_peak then
      update public.sources set trust = least(1, round((trust::numeric + (t ->> 'trustStep')::numeric), 4)) where id = o.source_id;
    elsif silent and had_history then
      update public.sources set trust = greatest(0, round((trust::numeric - (t ->> 'trustStep')::numeric), 4)) where id = o.source_id;
    end if;

    -- One coincidence per zone and start time, even if several outages of the zone share it.
    if o.zone_id is not null and not exists (
      select 1 from public.outages same
      where same.zone_id = o.zone_id and same.starts_at = o.starts_at and same.evaluated_at is not null
    ) then
      insert into public.zone_barrio as zb (zone_id, barrio_id, weight, origin)
      select o.zone_id, p.barrio_id, (t ->> 'zoneBarrioStep')::real, 'candidate'
      from public.report_peaks(o.service, o.starts_at) p
      where p.reports >= peak_size and not (p.barrio_id = any(o.barrio_ids))
      on conflict (zone_id, barrio_id) do update
        set weight = least(1, round((zb.weight::numeric + (t ->> 'zoneBarrioStep')::numeric), 4)),
            origin = case
              when round((zb.weight::numeric + (t ->> 'zoneBarrioStep')::numeric), 4) >= (t ->> 'learnedWeight')::numeric then 'learned'
              else zb.origin
            end,
            updated_at = now()
        where zb.origin in ('candidate', 'learned');
    end if;

    update public.outages set evaluated_at = now(), confirmed = confirmed_peak where id = o.id;
    evaluated := evaluated + 1;
  end loop;
  return evaluated;
end;
$$;

/**
 * §7, every minute: opens a crowd outage when enough attested devices report `out`, closes it
 * when `restored` wins or attested reports go stale, and links it to a scheduled outage so no
 * `crowd` push repeats an official one.
 */
create or replace function aggregate_reports() returns void
language plpgsql
set search_path = ''
as $$
declare
  t jsonb := public.thresholds();
  entry_since timestamptz := now() - make_interval(mins => (t ->> 'crowdEntryMinutes')::int);
begin
  update public.crowd_outages c set ended_at = now()
  where c.ended_at is null
    and (
      not exists (
        select 1 from public.reports r
        where r.barrio_id = c.barrio_id and r.service = c.service and r.weight = 1
          and r.received_at > now() - make_interval(hours => (t ->> 'crowdStaleHours')::int)
      )
      or exists (
        select 1 from public.crowd_devices(now() - make_interval(mins => (t ->> 'crowdExitMinutes')::int)) d
        where d.barrio_id = c.barrio_id and d.service = c.service
          and d.restored_devices > d.out_devices
      )
    );

  update public.crowd_outages c set peak_reports = greatest(c.peak_reports, ceil(d.out_devices)::int)
  from public.crowd_devices(entry_since) d
  where c.ended_at is null and d.barrio_id = c.barrio_id and d.service = c.service;

  insert into public.crowd_outages (barrio_id, service, started_at, peak_reports)
  select d.barrio_id, d.service, now(), ceil(d.out_devices)::int
  from public.crowd_devices(entry_since) d
  where d.out_devices >= (t ->> 'peakDistinctReports')::int
    and not exists (
      select 1 from public.crowd_outages c
      where c.barrio_id = d.barrio_id and c.service = d.service and c.ended_at is null
    );

  update public.crowd_outages c set matched_outage_id = (
    select o.id from public.outages o
    where o.service = c.service
      and c.barrio_id = any(o.barrio_ids)
      and o.tier in ('high', 'medium')
      and now() >= o.starts_at - make_interval(mins => (t ->> 'accuracyBeforeMinutes')::int)
      and now() <= coalesce(o.ends_at, o.starts_at + interval '1 day')
    order by o.starts_at desc
    limit 1
  )
  where c.ended_at is null and c.matched_outage_id is null;
end;
$$;

/**
 * §5.6: what the daily alert email should report. Empty when everything is fine.
 * `unattested_reports` catches a broken App Check setup (or an attack): crowd pushes stop.
 */
create or replace function pending_alerts() returns table (kind text, detail jsonb)
language sql
stable
set search_path = ''
as $$
  with t as (select public.thresholds() as v),
  recent as (
    select exists (
      select 1 from public.outages o where o.source_document_id = d.id and o.tier in ('high', 'medium')
    ) as published
    from public.source_documents d
    where d.status = 'extracted' and d.received_at > now() - interval '24 hours'
  )
  select 'low_share', jsonb_build_object('documents', count(*), 'low', count(*) filter (where not published))
  from recent
  having count(*) > 0
    and count(*) filter (where not published)::numeric / count(*)
      > (select (v ->> 'lowDocumentShare')::numeric from t)
  union all
  select 'silent_source', jsonb_build_object('source', d.source_id, 'lastReceivedAt', max(d.received_at))
  from public.source_documents d, t
  group by d.source_id, t.v
  having max(d.received_at) < now() - make_interval(hours => (t.v ->> 'silentSourceHours')::int)
    and count(*) filter (
      where d.received_at > now() - make_interval(hours => (t.v ->> 'silentSourceHours')::int)
        - make_interval(days => (t.v ->> 'activeSourceWindowDays')::int)
    ) >= (t.v ->> 'activeSourceDocuments')::int
  union all
  select 'failed_document', jsonb_build_object('id', d.id, 'source', d.source_id, 'error', d.last_error)
  from public.source_documents d
  where d.status = 'failed' and d.failure_alerted_at is null
  union all
  select 'unattested_reports', jsonb_build_object('reports', count(*), 'attested', count(*) filter (where r.weight = 1))
  from public.reports r, t
  where r.received_at > now() - interval '24 hours'
  group by t.v
  having count(*) >= (t.v ->> 'attestationMinReports')::int
    and count(*) filter (where r.weight = 1)::numeric / count(*) < (t.v ->> 'lowAttestedShare')::numeric
$$;
