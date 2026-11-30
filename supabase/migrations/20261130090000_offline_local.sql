-- Offline mode (markdown/tasks/offline-contract.md): the whole product runs on one machine, with the
-- local gateway (local/) in place of Supabase and the payment simulator (local/payment/) in place of
-- Midtrans. Two address rules that only name the hosted services must also accept the local ones.
-- Both stay as strict as before: only this machine (127.0.0.1 / localhost) is added, never "any http address".

-- 1. A service photo may sit in the local gateway's public bucket (this machine only, any port: the
--    throw-away test gateway uses another port), next to the hosted project's address.
alter table public.services drop constraint services_photo_url_check;

alter table public.services
  add constraint services_photo_url_check
    check (
      photo_url is null
      or photo_url ~ '^/images/[a-z0-9_-][a-z0-9._-]*$'
      or photo_url ~ '^https://[a-z0-9]{20}\.supabase\.co/storage/v1/object/public/service-photos/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
      or photo_url ~ '^http://(127\.0\.0\.1|localhost)(:[0-9]{2,5})?/storage/v1/object/public/service-photos/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
    );

-- 2. A payment page may be Midtrans' or the local simulator's (port 54330, this machine only).
alter table public.orders drop constraint orders_payment_url_check;

alter table public.orders
  add constraint orders_payment_url_check
    check (payment_url is null or payment_url ~ '^(https://app(\.sandbox)?\.midtrans\.com/|http://(127\.0\.0\.1|localhost):54330/)');

create or replace function public.attach_payment(p_order uuid, p_token text, p_url text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(p_url, '') !~ '^(https://app(\.sandbox)?\.midtrans\.com/|http://(127\.0\.0\.1|localhost):54330/)'
     or coalesce(btrim(p_token), '') = '' then
    raise exception 'payment_url_invalid';
  end if;

  update public.orders
  set payment_token = p_token, payment_url = p_url, payment_started_at = now()
  where id = p_order
    and customer_id = (select auth.uid())
    and status = 'pending_payment'
    and payment_url is null;

  if not found then
    raise exception 'order_not_payable';
  end if;
end;
$$;
