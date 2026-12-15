-- Viral-score weights, versioned. mashup-reweight writes a new active version
-- from render_events export/share outcomes; loadWeights() reads the latest.
CREATE TABLE public.mashup_score_weights (
  version integer PRIMARY KEY,
  weights jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  sample_size integer NOT NULL DEFAULT 0,
  stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX mashup_score_weights_one_active ON public.mashup_score_weights (active) WHERE active;
ALTER TABLE public.mashup_score_weights ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read mashup_score_weights" ON public.mashup_score_weights FOR SELECT USING (true);

-- v1 = the hand-tuned defaults in _shared/mashup/viral.ts (DEFAULT_WEIGHTS).
INSERT INTO public.mashup_score_weights (version, weights, stats) VALUES
  (1, '{"moment":0.34,"theme_era":0.2,"novelty":0.16,"structural_payoff":0.14,"mixability":0.1,"recognizability":0.06}', '{"source":"hand-tuned"}');

-- Schedules. Admin endpoints need the token from Vault (never committed):
--   select vault.create_secret('<MASHUP_ADMIN_TOKEN>', 'mashup_admin_token');
SELECT cron.schedule(
  'mashup-reweight-weekly',
  '17 4 * * 1',
  $$
  SELECT net.http_post(
    url := 'https://guswjpdwfcrvjqzjswnv.supabase.co/functions/v1/mashup-reweight',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-admin-token', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'mashup_admin_token' LIMIT 1)
    ),
    body := '{}'::jsonb
  );
  $$
);

SELECT cron.schedule(
  'mashup-storage-cleanup',
  '*/30 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://guswjpdwfcrvjqzjswnv.supabase.co/functions/v1/mashup-render',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-admin-token', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'mashup_admin_token' LIMIT 1)
    ),
    body := '{"action":"cleanup"}'::jsonb
  );
  $$
);
