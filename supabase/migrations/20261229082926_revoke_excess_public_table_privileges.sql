REVOKE TRUNCATE, TRIGGER, REFERENCES, MAINTAIN
ON TABLE public.content_generations, public.projects, public.usage_logs
FROM anon, authenticated;
