-- ============================================
-- Local Project Bridge
-- Adds source_type 'local' plus device-pairing and
-- write-grant columns to studio_projects, and a
-- local_devices table for authenticated device pairing.
-- ============================================

BEGIN;

-- source_type: 'local' = user-owned folder on a paired device,
-- bound in place (never copied) by the local terminal server.
ALTER TABLE public.studio_projects
  DROP CONSTRAINT IF EXISTS studio_projects_source_type_check;

ALTER TABLE public.studio_projects
  ADD CONSTRAINT studio_projects_source_type_check
  CHECK (
    source_type IN ('github', 'blank', 'template', 'local')
  );

-- Absolute canonical path of the user-owned folder on the device.
-- Server-validated against authorized roots before insert; the
-- terminal server re-validates against its own allowlist at bind time.
ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_path TEXT;

-- Paired device (local_devices.id) this project is bound to.
ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_device_id UUID;

-- Explicit per-project write/exec grant. Reads (file tree, preview
-- status) do not require it; mutations and command execution do.
ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_write_granted BOOLEAN NOT NULL DEFAULT false;

-- When the grant was last toggled, for audit/display.
ALTER TABLE public.studio_projects
  ADD COLUMN IF NOT EXISTS local_write_granted_at TIMESTAMPTZ;

-- Devices paired to a user account. A device is the local
-- terminal-server instance the deployment is configured to reach;
-- pairing proves the user intentionally trusts that instance.
CREATE TABLE IF NOT EXISTS public.local_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- sha256("litt-local-device:" + Ed25519 public key PEM) of the
  -- terminal-server device identity (added by 20261123000000).
  -- Server-derived; pairing proves key possession via nonce signature.
  fingerprint TEXT NOT NULL,
  paired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS local_devices_user_id_idx
  ON public.local_devices (user_id);

-- Device binding integrity: a local project's device pointer must
-- reference a real pairing row. Devices are revoked, never deleted,
-- so RESTRICT is safe and surfaces accidental deletes loudly.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'studio_projects_local_device_id_fkey'
      AND conrelid = 'public.studio_projects'::regclass
  ) THEN
    ALTER TABLE public.studio_projects
      ADD CONSTRAINT studio_projects_local_device_id_fkey
      FOREIGN KEY (local_device_id)
      REFERENCES public.local_devices (id)
      ON DELETE RESTRICT;
  END IF;
END $$;

-- Bound-workspace revocation push looks projects up by device.
CREATE INDEX IF NOT EXISTS studio_projects_local_device_id_idx
  ON public.studio_projects (local_device_id)
  WHERE local_device_id IS NOT NULL;

ALTER TABLE public.local_devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_all_local_devices ON public.local_devices;
CREATE POLICY service_role_all_local_devices
  ON public.local_devices
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMIT;
