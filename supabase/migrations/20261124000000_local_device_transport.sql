-- Local PC Bridge — cloud relay transport for paired devices.
--
-- transport='lan'   → the device is the terminal-server this deployment
--                     reaches directly (TERMINAL_SERVER_* env). This is
--                     the existing behavior and stays the default.
-- transport='relay' → the device is reached through the authenticated
--                     cloud relay (/d/<fingerprint> proxy). The
--                     fingerprint is the same Ed25519-derived value the
--                     relay routes on, so no extra column is needed.
--
-- Idempotent; safe to re-run.

alter table public.local_devices
  add column if not exists transport text not null default 'lan';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'local_devices_transport_check'
      and conrelid = 'public.local_devices'::regclass
  ) then
    alter table public.local_devices
      add constraint local_devices_transport_check
      check (transport in ('lan', 'relay'));
  end if;
end $$;
