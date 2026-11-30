-- Offline mode: a cleaner's uploaded photo sits in the local gateway's public bucket. As for service photos
-- (20261130090000_offline_local.sql), only this machine is added, and only that bucket; https stays as it was.
alter table public.cleaners drop constraint cleaners_photo_url_check;

alter table public.cleaners
  add constraint cleaners_photo_url_check
    check (
      photo_url is null
      or photo_url ~ '^(/images/[a-z0-9._-]+|https://\S+)$'
      or photo_url ~ '^http://(127\.0\.0\.1|localhost)(:[0-9]{2,5})?/storage/v1/object/public/cleaner-photos/[A-Za-z0-9/_.-]+$'
    );
