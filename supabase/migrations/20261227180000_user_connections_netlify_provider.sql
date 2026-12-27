-- Netlify PAT connections write provider='netlify' and DELETE writes
-- status='revoked' (same revoked status as GitHub PAT disconnect), but the
-- original user_connections checks allowed neither. Widen both checks,
-- preserving every previously allowed value.

ALTER TABLE public.user_connections
  DROP CONSTRAINT IF EXISTS user_connections_provider_check;
ALTER TABLE public.user_connections
  ADD CONSTRAINT user_connections_provider_check
  CHECK (provider IN (
    'google', 'microsoft', 'github', 'meta',
    'slack', 'notion', 'dropbox', 'netlify'
  ));

ALTER TABLE public.user_connections
  DROP CONSTRAINT IF EXISTS user_connections_status_check;
ALTER TABLE public.user_connections
  ADD CONSTRAINT user_connections_status_check
  CHECK (status IN (
    'connected', 'degraded', 'expired',
    'missing_permission', 'disconnected', 'revoked'
  ));
