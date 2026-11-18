-- Local Project Bridge hardening:
--   1. Split command-execution permission from file-write permission.
--      local_write_granted gates /ws-files mutations; local_exec_granted
--      gates /internal exec + preview start/ensure-env/restart. Reads stay
--      available to the owning user without either grant.
--   2. Device identity moves from a URL-derived hash to a per-install
--      Ed25519 keypair held by the terminal server. local_devices stores
--      the device public key so pairing can prove possession via a
--      server-issued nonce signature.

BEGIN;

alter table public.studio_projects
  add column if not exists local_exec_granted boolean not null default false,
  add column if not exists local_exec_granted_at timestamptz;

alter table public.local_devices
  add column if not exists public_key text;

comment on column public.studio_projects.local_exec_granted is
  'Explicit per-project grant for command execution and preview start on a device-bound local folder.';
comment on column public.local_devices.public_key is
  'Ed25519 public key (SPKI PEM) of the paired terminal-server device identity. Fingerprint = sha256("litt-local-device:" + publicKeyPem).';

COMMIT;
