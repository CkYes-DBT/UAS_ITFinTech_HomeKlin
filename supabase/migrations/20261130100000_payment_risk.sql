-- Payment risk (fraud gate): before a charge is made, the server scores the payment (fraud service, or the
-- praktikum rules when it is down) and the decision is recorded here: allow, review (a risk analyst
-- decides in /admin/risk) or block. Offline contract: markdown/tasks/offline-contract.md.
--
-- Privacy and access: every table has row-level security on and no policy, and no grant to signed-in
-- users, so nobody reads or writes them through the API. Writes go through functions that only the
-- service role may run (the server, never a browser); the admin console reads through functions that
-- refuse anyone who is not an admin. The customer never sees a score or a reason. No raw e-mail is kept:
-- failed logins are stored under a SHA-256 hash of the lower-cased address, the device as a hash of a
-- random cookie value. Every assessment and every review is also written to an append-only audit table.

-- 1. Failed sign-ins, by hash of the address (a hash is enough to count; the address itself is not kept).
create table public.login_failures (
  id bigint generated always as identity primary key,
  email_hash text not null check (email_hash ~ '^[0-9a-f]{64}$'),
  failed_at timestamptz not null default now()
);
create index login_failures_recent on public.login_failures (email_hash, failed_at desc);

-- 2. Devices a customer has paid from, as a hash of the random cookie the server sets.
create table public.payment_devices (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references auth.users (id) on delete cascade,
  device_hash text not null check (device_hash ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (customer_id, device_hash)
);

-- 3. Rough centre of each service area, for "how far from the customer's usual area is this order".
-- Not a foreign key: the areas are seeded after the migrations run, and a missing area simply has no distance.
create table public.service_area_coordinates (
  area_id text primary key,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180)
);
insert into public.service_area_coordinates (area_id, latitude, longitude) values
  ('jakarta-selatan', -6.2615, 106.8106),
  ('jakarta-pusat', -6.1862, 106.8341),
  ('jakarta-barat', -6.1683, 106.7588),
  ('jakarta-timur', -6.2250, 106.9004),
  ('jakarta-utara', -6.1384, 106.8630);

-- 4. One row for every time the gate assessed a payment.
create table public.payment_risk_assessments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  customer_id uuid not null references auth.users (id) on delete cascade,
  -- The order's payment attempt number when it was assessed (the charge it would have become is the next one).
  attempt integer not null check (attempt >= 0),
  channel text not null check (channel in ('QRIS', 'Transfer', 'E-Wallet', 'Kartu')),
  amount_idr integer not null check (amount_idr > 0),
  features jsonb not null check (jsonb_typeof(features) = 'object'),
  score numeric(5, 4) not null check (score between 0 and 1),
  decision text not null check (decision in ('allow', 'review', 'block')),
  expected_loss_idr integer not null check (expected_loss_idr >= 0),
  reasons jsonb not null default '[]' check (jsonb_typeof(reasons) = 'array' and jsonb_array_length(reasons) <= 4),
  model_version text not null check (char_length(model_version) between 1 and 60),
  thresholds jsonb not null default '{}' check (jsonb_typeof(thresholds) = 'object'),
  -- Only a review has a review status.
  review_status text check (review_status in ('pending', 'approved', 'rejected')),
  reviewer_id uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  note text check (note is null or char_length(note) <= 300),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  created_at timestamptz not null default now(),
  check ((decision = 'review') = (review_status is not null)),
  check ((review_status in ('approved', 'rejected')) = (reviewed_at is not null))
);
create index payment_risk_by_customer on public.payment_risk_assessments (customer_id, created_at desc);
create index payment_risk_by_order on public.payment_risk_assessments (order_id, created_at desc);
create index payment_risk_pending on public.payment_risk_assessments (created_at) where review_status = 'pending';

-- 5. Append-only audit of what happened to an assessment.
create table public.payment_risk_audit (
  id bigint generated always as identity primary key,
  assessment_id uuid not null,
  action text not null check (action in ('assessed', 'approved', 'rejected')),
  actor_id uuid,
  detail jsonb not null default '{}',
  at timestamptz not null default now()
);

alter table public.login_failures enable row level security;
alter table public.payment_devices enable row level security;
alter table public.service_area_coordinates enable row level security;
alter table public.payment_risk_assessments enable row level security;
alter table public.payment_risk_audit enable row level security;
revoke all on table public.login_failures from anon, authenticated;
revoke all on table public.payment_devices from anon, authenticated;
revoke all on table public.service_area_coordinates from anon, authenticated;
revoke all on table public.payment_risk_assessments from anon, authenticated;
revoke all on table public.payment_risk_audit from anon, authenticated;

comment on table public.payment_risk_assessments is
  'Fraud gate decisions. No policies and no grants: written by record_payment_risk() (service role), read by the admin_risk_* functions (admin).';

-- The audit cannot be changed or deleted, by anyone.
create function public.payment_risk_audit_frozen()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_is_append_only';
end;
$$;
create trigger payment_risk_audit_no_change
  before update or delete on public.payment_risk_audit
  for each row execute function public.payment_risk_audit_frozen();

-- An assessment keeps what it decided: only the review fields may change, and only once, from pending.
-- It is never deleted (except with its order or customer, by the foreign keys' cascade).
create function public.payment_risk_assessment_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.order_id, new.customer_id, new.attempt, new.channel, new.amount_idr, new.features, new.score,
        new.decision, new.expected_loss_idr, new.reasons, new.model_version, new.thresholds, new.latency_ms, new.created_at)
       is distinct from
       (old.id, old.order_id, old.customer_id, old.attempt, old.channel, old.amount_idr, old.features, old.score,
        old.decision, old.expected_loss_idr, old.reasons, old.model_version, old.thresholds, old.latency_ms, old.created_at) then
      raise exception 'assessment_is_fixed';
    end if;
    if old.review_status is distinct from 'pending' and new.review_status is distinct from old.review_status then
      raise exception 'review_already_decided';
    end if;
  end if;
  return new;
end;
$$;
create trigger payment_risk_assessment_guard_update
  before update on public.payment_risk_assessments
  for each row execute function public.payment_risk_assessment_guard();

create function public.payment_risk_audit_write()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.payment_risk_audit (assessment_id, action, actor_id, detail)
    values (new.id, 'assessed', null, jsonb_build_object('decision', new.decision, 'score', new.score, 'model_version', new.model_version));
  elsif new.review_status in ('approved', 'rejected') and old.review_status is distinct from new.review_status then
    insert into public.payment_risk_audit (assessment_id, action, actor_id, detail)
    values (new.id, new.review_status, new.reviewer_id, jsonb_build_object('note', new.note));
  end if;
  return new;
end;
$$;
create trigger payment_risk_assessment_audit
  after insert or update on public.payment_risk_assessments
  for each row execute function public.payment_risk_audit_write();

-- 6. Records a failed sign-in (by hash). The server calls it from the login actions.
create function public.record_login_failure(p_email_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(p_email_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'email_hash_invalid';
  end if;
  insert into public.login_failures (email_hash) values (p_email_hash);
  -- Old rows are of no use to the 24 h window: keep the table small.
  delete from public.login_failures where failed_at < now() - interval '3 days';
end;
$$;

-- 7. The features of a payment, computed from real data (contract: markdown/tasks/offline-contract.md).
-- Counts are of earlier assessments of the same customer, so the payment being assessed is not counted.
create function public.payment_risk_features(p_order uuid, p_channel text, p_device_hash text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_order record;
  v_created timestamptz;
  v_email text;
  v_avg numeric;
  v_usual text;
  v_here record;
  v_there record;
  v_distance numeric := 0;
  v_address text;
begin
  if p_channel not in ('QRIS', 'Transfer', 'E-Wallet', 'Kartu') then
    raise exception 'channel_invalid';
  end if;

  select o.id, o.customer_id, o.price_idr, o.area_id, o.address into v_order
  from public.orders as o where o.id = p_order;
  if not found then
    raise exception 'order_not_found';
  end if;

  select p.created_at into v_created from public.profiles as p where p.id = v_order.customer_id;
  select u.email into v_email from auth.users as u where u.id = v_order.customer_id;
  v_address := regexp_replace(lower(btrim(v_order.address)), '\s+', ' ', 'g');

  -- The customer's usual level: the average price of their other orders that were not given up.
  select avg(o.price_idr) into v_avg
  from public.orders as o
  where o.customer_id = v_order.customer_id and o.id <> p_order and o.status in ('pending_payment', 'paid');

  -- Their usual area: the one they booked most often before.
  select o.area_id into v_usual
  from public.orders as o
  where o.customer_id = v_order.customer_id and o.id <> p_order
  group by o.area_id order by count(*) desc, max(o.created_at) desc limit 1;
  if v_usual is not null then
    select c.latitude, c.longitude into v_there from public.service_area_coordinates as c where c.area_id = v_usual;
    select c.latitude, c.longitude into v_here from public.service_area_coordinates as c where c.area_id = v_order.area_id;
    if v_there.latitude is not null and v_here.latitude is not null then
      -- Haversine distance in km.
      v_distance := 2 * 6371 * asin(sqrt(
        power(sin(radians(v_here.latitude - v_there.latitude) / 2), 2)
        + cos(radians(v_there.latitude)) * cos(radians(v_here.latitude))
          * power(sin(radians(v_here.longitude - v_there.longitude) / 2), 2)));
    end if;
  end if;

  return jsonb_build_object(
    'channel', p_channel,
    'hour', extract(hour from now() at time zone 'Asia/Jakarta')::integer,
    'amount', v_order.price_idr,
    'acct_age_days', greatest(0, floor(extract(epoch from now() - coalesce(v_created, now())) / 86400))::integer,
    'new_device', case when p_device_hash ~ '^[0-9a-f]{64}$' and exists (
        select 1 from public.payment_devices as d where d.customer_id = v_order.customer_id and d.device_hash = p_device_hash
      ) then 0 else 1 end,
    'new_beneficiary', case when exists (
        select 1 from public.orders as o
        where o.customer_id = v_order.customer_id and o.id <> p_order and o.status in ('pending_payment', 'paid')
          and regexp_replace(lower(btrim(o.address)), '\s+', ' ', 'g') = v_address
      ) then 0 else 1 end,
    'txn_count_1h', (select count(*) from public.payment_risk_assessments as a
      where a.customer_id = v_order.customer_id and a.created_at > now() - interval '1 hour'),
    'txn_count_24h', (select count(*) from public.payment_risk_assessments as a
      where a.customer_id = v_order.customer_id and a.created_at > now() - interval '24 hours'),
    'failed_login_24h', (select count(*) from public.login_failures as f
      where v_email is not null
        and f.email_hash = encode(sha256(convert_to(lower(btrim(v_email)), 'UTF8')), 'hex')
        and f.failed_at > now() - interval '24 hours'),
    'geo_distance_km', round(v_distance, 1),
    'amount_vs_avg', case when v_avg is null or v_avg = 0 then 1 else round(v_order.price_idr / v_avg, 2) end
  );
end;
$$;

-- 8. Where an order stands with the gate: 'approved' (an analyst cleared it, which covers its next
-- attempts), 'rejected', 'pending' (a review is waiting), or null (nothing yet). The latest review wins.
create function public.payment_risk_order_state(p_order uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select a.review_status
  from public.payment_risk_assessments as a
  where a.order_id = p_order and a.review_status is not null
  order by a.created_at desc, a.id
  limit 1;
$$;

-- 9. Stores one assessment. Never raises for a decision that is valid; raises when it cannot be recorded
-- (the server then does not charge). Also remembers the device.
create function public.record_payment_risk(
  p_order uuid,
  p_channel text,
  p_device_hash text,
  p_features jsonb,
  p_score numeric,
  p_decision text,
  p_expected_loss integer,
  p_reasons jsonb,
  p_model_version text,
  p_thresholds jsonb,
  p_latency_ms integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order record;
  v_id uuid;
begin
  select o.customer_id, o.price_idr, o.payment_attempt into v_order from public.orders as o where o.id = p_order;
  if not found then
    raise exception 'order_not_found';
  end if;

  insert into public.payment_risk_assessments (
    order_id, customer_id, attempt, channel, amount_idr, features, score, decision, expected_loss_idr,
    reasons, model_version, thresholds, review_status, latency_ms
  ) values (
    p_order, v_order.customer_id, v_order.payment_attempt, p_channel, v_order.price_idr, p_features, p_score, p_decision,
    greatest(coalesce(p_expected_loss, 0), 0), coalesce(p_reasons, '[]'), p_model_version, coalesce(p_thresholds, '{}'),
    case when p_decision = 'review' then 'pending' end, greatest(coalesce(p_latency_ms, 0), 0)
  ) returning id into v_id;

  if p_device_hash ~ '^[0-9a-f]{64}$' then
    insert into public.payment_devices (customer_id, device_hash) values (v_order.customer_id, p_device_hash)
    on conflict (customer_id, device_hash) do update set last_seen_at = now();
  end if;

  return v_id;
end;
$$;

-- 10. An analyst's decision on a waiting review. Admin only. Approving lets the customer pay (and covers
-- the order's next attempts); rejecting cancels the order and frees its place, so the fraud is stopped.
create function public.decide_payment_risk(p_assessment uuid, p_approve boolean, p_note text default null)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_status text := case when p_approve then 'approved' else 'rejected' end;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_admin() then
    raise exception 'not_admin';
  end if;
  if p_approve is null then
    raise exception 'decision_missing';
  end if;
  if v_note is not null and char_length(v_note) > 300 then
    raise exception 'note_too_long';
  end if;

  select a.id, a.order_id, a.review_status into v_row
  from public.payment_risk_assessments as a where a.id = p_assessment for update;
  if not found then
    raise exception 'assessment_not_found';
  end if;
  if v_row.review_status is distinct from 'pending' then
    raise exception 'not_pending';
  end if;

  update public.payment_risk_assessments
  set review_status = v_status, reviewer_id = (select auth.uid()), reviewed_at = now(), note = v_note
  where id = p_assessment;

  if not p_approve then
    update public.availability_slots as s
    set booked = s.booked - 1
    from public.orders as o
    where o.id = v_row.order_id and o.status = 'pending_payment' and s.id = o.slot_id and s.booked > 0;
    update public.orders set status = 'cancelled', payment_result_at = now()
    where id = v_row.order_id and status = 'pending_payment';
  end if;
  return v_status;
end;
$$;

-- 11. What the admin console shows. All refuse anyone who is not an admin.
create function public.admin_risk_kpis(p_days integer default 30)
returns table (
  assessed bigint,
  held bigint,
  blocked bigint,
  loss_prevented_idr bigint,
  review_precision numeric,
  median_decision_seconds numeric,
  latency_p95_ms integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin';
  end if;
  return query
  select
    count(*),
    count(*) filter (where a.decision = 'review'),
    count(*) filter (where a.decision = 'block'),
    coalesce(sum(a.expected_loss_idr) filter (where a.decision = 'block' or a.review_status = 'rejected'), 0)::bigint,
    case when count(*) filter (where a.review_status in ('approved', 'rejected')) = 0 then null
      else (count(*) filter (where a.review_status = 'rejected'))::numeric
           / (count(*) filter (where a.review_status in ('approved', 'rejected'))) end,
    (percentile_cont(0.5) within group (order by extract(epoch from a.reviewed_at - a.created_at))
      filter (where a.reviewed_at is not null))::numeric,
    (percentile_disc(0.95) within group (order by a.latency_ms))::integer
  from public.payment_risk_assessments as a
  where a.created_at > now() - make_interval(days => greatest(coalesce(p_days, 30), 1));
end;
$$;

create function public.admin_risk_queue()
returns table (
  assessment_id uuid,
  order_id uuid,
  order_code text,
  channel text,
  amount_idr integer,
  score numeric,
  expected_loss_idr integer,
  reasons jsonb,
  features jsonb,
  model_version text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin';
  end if;
  return query
  select a.id, a.order_id, o.code, a.channel, a.amount_idr, a.score, a.expected_loss_idr, a.reasons, a.features,
         a.model_version, a.created_at
  from public.payment_risk_assessments as a
  join public.orders as o on o.id = a.order_id
  where a.review_status = 'pending'
  order by a.created_at;
end;
$$;

-- Recent decisions, newest first. p_filter: null (all), 'allow', 'review', 'block', 'approved', 'rejected'.
create function public.admin_risk_recent(p_filter text default null, p_limit integer default 50)
returns table (
  assessment_id uuid,
  order_code text,
  channel text,
  amount_idr integer,
  score numeric,
  decision text,
  review_status text,
  expected_loss_idr integer,
  reasons jsonb,
  model_version text,
  note text,
  created_at timestamptz,
  reviewed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin';
  end if;
  if p_filter is not null and p_filter not in ('allow', 'review', 'block', 'approved', 'rejected') then
    raise exception 'filter_invalid';
  end if;
  return query
  select a.id, o.code, a.channel, a.amount_idr, a.score, a.decision, a.review_status, a.expected_loss_idr, a.reasons,
         a.model_version, a.note, a.created_at, a.reviewed_at
  from public.payment_risk_assessments as a
  join public.orders as o on o.id = a.order_id
  where p_filter is null
     or a.decision = p_filter
     or a.review_status = p_filter
  order by a.created_at desc
  limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on function public.payment_risk_audit_frozen() from public, anon, authenticated;
revoke all on function public.payment_risk_assessment_guard() from public, anon, authenticated;
revoke all on function public.payment_risk_audit_write() from public, anon, authenticated;
revoke all on function public.record_login_failure(text) from public, anon, authenticated;
revoke all on function public.payment_risk_features(uuid, text, text) from public, anon, authenticated;
revoke all on function public.payment_risk_order_state(uuid) from public, anon, authenticated;
revoke all on function public.record_payment_risk(uuid, text, text, jsonb, numeric, text, integer, jsonb, text, jsonb, integer) from public, anon, authenticated;
revoke all on function public.decide_payment_risk(uuid, boolean, text) from public, anon;
revoke all on function public.admin_risk_kpis(integer) from public, anon;
revoke all on function public.admin_risk_queue() from public, anon;
revoke all on function public.admin_risk_recent(text, integer) from public, anon;
grant execute on function public.record_login_failure(text) to service_role;
grant execute on function public.payment_risk_features(uuid, text, text) to service_role;
grant execute on function public.payment_risk_order_state(uuid) to service_role;
grant execute on function public.record_payment_risk(uuid, text, text, jsonb, numeric, text, integer, jsonb, text, jsonb, integer) to service_role;
-- The admin functions check is_admin() themselves, so a customer or agency who calls them is refused.
grant execute on function public.decide_payment_risk(uuid, boolean, text) to authenticated;
grant execute on function public.admin_risk_kpis(integer) to authenticated;
grant execute on function public.admin_risk_queue() to authenticated;
grant execute on function public.admin_risk_recent(text, integer) to authenticated;
