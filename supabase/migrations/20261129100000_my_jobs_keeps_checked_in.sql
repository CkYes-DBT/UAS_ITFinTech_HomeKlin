-- QA run 2026-11-29 (PET_080, LNJ_033): my_jobs() dropped every unfinished job 12 hours after its window
-- ended, also one the cleaner had checked in to. The cleaner then saw "Pekerjaan tidak ditemukan" and
-- could never check out, so "Belum check-out" stayed open for good (check_out() itself has no time
-- limit). A checked-in job now stays on the list until it is checked out. One nobody checked in to
-- still leaves after 12 hours, and a finished one after a day. The return type is unchanged, so
-- create or replace keeps the grants. Otherwise as in 20261114140000_customer_note.sql.
-- Refusal: not_cleaner.

create or replace function public.my_jobs()
returns table (
  order_id uuid,
  service_id text,
  area_id text,
  starts_at timestamptz,
  ends_at timestamptz,
  address text,
  contact_phone text,
  customer_name text,
  stream_consent boolean,
  checked_in_at timestamptz,
  completed_at timestamptz,
  order_code text,
  customer_note text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.current_role_is('cleaner') then
    raise exception 'not_cleaner' using errcode = '42501';
  end if;

  return query
    select o.id, o.service_id, o.area_id, o.starts_at, o.ends_at, o.address, o.contact_phone,
      p.full_name, o.stream_consent, o.checked_in_at, o.completed_at, o.code, o.customer_note
    from public.orders as o
    left join public.profiles as p on p.id = o.customer_id
    where o.cleaner_id = (select auth.uid())
      and o.status = 'paid'
      and (
        (o.completed_at is null and (o.checked_in_at is not null or o.ends_at > now() - interval '12 hours'))
        or o.completed_at > now() - interval '1 day'
      )
    order by o.starts_at;
end;
$$;
