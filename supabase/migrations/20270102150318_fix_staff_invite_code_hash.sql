CREATE OR REPLACE FUNCTION public.create_staff_invite(
  p_label text,
  p_days integer,
  p_code text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_hash text;
  v_id uuid;
BEGIN
  IF NOT private.is_admin() THEN
    RAISE EXCEPTION 'admin only';
  END IF;
  IF length(trim(coalesce(p_label, ''))) < 2 THEN
    RAISE EXCEPTION 'label required';
  END IF;
  IF length(trim(coalesce(p_code, ''))) < 12 THEN
    RAISE EXCEPTION 'invite code must contain at least 12 characters';
  END IF;

  -- Hash the exact one-time code shown to the employee; join_staff_with_invite hashes this same value.
  v_hash := encode(extensions.digest(trim(p_code), 'sha256'), 'hex');

  INSERT INTO public.staff_invites(code_hash, label, created_by, expires_at)
  VALUES (
    v_hash,
    trim(p_label),
    auth.uid(),
    CASE WHEN coalesce(p_days, 0) > 0 THEN now() + make_interval(days => p_days) ELSE NULL END
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION public.create_staff_invite(text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_staff_invite(text, integer, text) TO authenticated, service_role;
