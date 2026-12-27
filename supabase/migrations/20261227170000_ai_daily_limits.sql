-- Daily Claude limits, split by guest / signed-in (Beka 2026-12-27: "კიბატონო
-- შევზღუდოთ"), with a dashboard warning at 50 % and 80 %.
-- The limits live HERE, not in the code: change max_calls and it applies at once.

ALTER TABLE public.api_logs ADD COLUMN IF NOT EXISTS signed_in BOOLEAN;
COMMENT ON COLUMN public.api_logs.signed_in IS
  'Who triggered the Claude call: true = signed-in user, false = guest, null = route does not say.';

CREATE TABLE IF NOT EXISTS public.ai_daily_limits (
  label      TEXT NOT NULL,                 -- api_logs.label; '(other)' = unlabelled and unknown labels
  audience   TEXT NOT NULL CHECK (audience IN ('guest','user','all')),
  max_calls  INTEGER NOT NULL CHECK (max_calls >= 0),
  name_ka    TEXT NOT NULL,                 -- shown on the dashboard
  PRIMARY KEY (label, audience)
);
COMMENT ON TABLE public.ai_daily_limits IS
  'Max Claude calls per label and audience in any rolling 24 h. Read by ai_budget() before every call and by private.budget_eval() for the dashboard warning.';
ALTER TABLE public.ai_daily_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_daily_limits FROM anon, authenticated;

INSERT INTO public.ai_daily_limits (label, audience, max_calls, name_ka) VALUES
  ('guide',             'user',  150,  'ახალი გიდები'),
  ('attractions',       'guest', 60,   'ახალი სიები (სტუმრები)'),
  ('attractions',       'user',  150,  'ახალი სიები (შესული)'),
  ('guide-alias',       'all',   2000, 'გიდის დუბლის შემოწმება'),
  ('museum-highlights', 'all',   100,  'მუზეუმის ნამუშევრები'),
  ('time-machine',      'all',   100,  'დროის მანქანა'),
  ('(other)',           'all',   2000, 'ძებნის ამოცნობა')
ON CONFLICT (label, audience) DO NOTHING;

-- Calls used in the last 24 h and the ceiling that applies to this caller.
-- Requests Anthropic refused outright (4xx) cost nothing and are not counted.
CREATE OR REPLACE FUNCTION public.ai_budget(p_label TEXT, p_signed_in BOOLEAN DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  l public.ai_daily_limits;
  v_used INTEGER;
BEGIN
  SELECT * INTO l FROM public.ai_daily_limits d
  WHERE (d.label = p_label AND d.audience = CASE WHEN p_signed_in THEN 'user' WHEN NOT p_signed_in THEN 'guest' ELSE 'all' END)
     OR (d.label = p_label AND d.audience = 'all')
     OR (d.label = '(other)' AND d.audience = 'all')
  ORDER BY (d.label = '(other)'), (d.audience = 'all') LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT count(*) INTO v_used FROM public.api_logs a
  WHERE a.created_at > now() - interval '24 hours'
    AND ((p_label IS NULL AND a.label IS NULL) OR a.label = p_label)
    AND (l.audience = 'all' OR a.signed_in = (l.audience = 'user'))
    AND (a.ok OR a.status IS NULL OR a.status NOT BETWEEN 400 AND 499);
  RETURN jsonb_build_object('used', v_used, 'max', l.max_calls, 'audience', l.audience);
END $$;
REVOKE ALL ON FUNCTION public.ai_budget(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_budget(TEXT, BOOLEAN) TO service_role;

-- Dashboard warning. Runs right after health_eval() and raises this run's
-- "Claude გენერაცია" card: 50 % = yellow (dashboard only), 80 % = orange
-- (also a phone alert, through the existing two-runs-in-a-row rule).
-- A worse status already on the card is left alone.
CREATE OR REPLACE FUNCTION private.budget_eval(p_now TIMESTAMPTZ DEFAULT now())
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_all JSONB; v_top NUMERIC; v_st TEXT; v_text TEXT;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object('label', label, 'audience', audience, 'name', name_ka,
           'used', used, 'max', max_calls, 'pct', pct) ORDER BY pct DESC), '[]'::jsonb),
         max(pct),
         string_agg(CASE WHEN pct >= 100 THEN format('%s ამოიწურა: %s/%s', name_ka, used, max_calls)
                         ELSE format('%s: %s/%s (%s%%)', name_ka, used, max_calls, pct) END, '; ' ORDER BY pct DESC)
           FILTER (WHERE pct >= 50)
    INTO v_all, v_top, v_text
  FROM (
    SELECT d.*, u.used, floor(100.0 * u.used / greatest(d.max_calls, 1)) pct
    FROM public.ai_daily_limits d
    CROSS JOIN LATERAL (
      SELECT count(*) used FROM public.api_logs a
      WHERE a.created_at > p_now - interval '24 hours'
        AND (a.label = d.label OR (d.label = '(other)' AND a.label IS NULL))
        AND (d.audience = 'all' OR a.signed_in = (d.audience = 'user'))
        AND (a.ok OR a.status IS NULL OR a.status NOT BETWEEN 400 AND 499)) u
  ) x;
  v_st := CASE WHEN v_top >= 80 THEN 'orange' WHEN v_top >= 50 THEN 'yellow' ELSE 'green' END;

  UPDATE public.health_checks h SET
    details = h.details || jsonb_build_object('budget', v_all)
      || CASE WHEN v_st <> 'green' AND private.health_rank(v_st) > private.health_rank(h.status)
              THEN jsonb_build_object('summary', 'დღიური ლიმიტი — ' || v_text || '.') ELSE '{}'::jsonb END,
    status = CASE WHEN v_st <> 'green' AND private.health_rank(v_st) > private.health_rank(h.status)
                  THEN v_st ELSE h.status END
  WHERE h.stream = 'claude' AND h.layer = 'volume' AND h.checked_at = p_now;
EXCEPTION WHEN OTHERS THEN
  -- the warning must never stop the health run itself
  RAISE WARNING 'budget_eval: %', SQLERRM;
END $$;
REVOKE ALL ON FUNCTION private.budget_eval(TIMESTAMPTZ) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.health_run()
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $function$
declare v_now timestamptz := date_trunc('second', now());
begin
  perform private.health_eval(v_now);
  perform private.budget_eval(v_now);
  perform private.health_alerts_update(v_now);
  delete from health_checks where checked_at < now() - interval '60 days';
  delete from health_outbox where created_at < now() - interval '60 days';
  delete from health_canary_audio where created_at < now() - interval '60 days';
  return (select jsonb_object_agg(stream, status) from health_alerts);
end; $function$;
