ALTER POLICY activity_log_insert
ON public.activity_log
WITH CHECK (private.is_staff());
