-- Render jobs (plan + status). Holds derived data only: the plan, shift report,
-- viral breakdown and the path of a short-lived output object. No audio.
CREATE TABLE public.mashup_renders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'rendering', 'completed', 'failed', 'expired')),
  mode text NOT NULL DEFAULT 'clip' CHECK (mode IN ('clip', 'full')),
  plan jsonb NOT NULL,
  shift_report jsonb NOT NULL DEFAULT '[]'::jsonb,
  viral jsonb NOT NULL DEFAULT '{}'::jsonb,
  clip_path text,
  full_path text,
  measured_lufs numeric(5,2),
  callback_token text NOT NULL DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  error text,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX mashup_renders_expires_idx ON public.mashup_renders (expires_at) WHERE status <> 'expired';
ALTER TABLE public.mashup_renders ENABLE ROW LEVEL SECURITY;
-- No public policies: render rows (incl. callback_token) are only reachable through mashup-render.

CREATE TRIGGER mashup_renders_touch BEFORE UPDATE ON public.mashup_renders
  FOR EACH ROW EXECUTE FUNCTION public.mashup_touch_updated_at();
