CREATE TABLE public.ebay_seller_setup_operations (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('PRODUCTION', 'SANDBOX')),
  seller_account_id text NOT NULL CHECK (seller_account_id ~ '^[0-9a-f]{64}$'),
  operation_key text NOT NULL CHECK (operation_key ~ '^[a-zA-Z0-9-]{12,64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
  lease_expires_at timestamptz NOT NULL,
  lease_generation bigint NOT NULL CHECK (lease_generation > 0),
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, environment, operation_key),
  CHECK (result::text !~* '(access.?token|refresh.?token|credential|authorization)')
);

CREATE TABLE public.ebay_seller_setup_locks (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('PRODUCTION', 'SANDBOX')),
  seller_account_id text NOT NULL CHECK (seller_account_id ~ '^[0-9a-f]{64}$'),
  operation_key text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  lease_generation bigint NOT NULL CHECK (lease_generation > 0),
  PRIMARY KEY (user_id, environment, seller_account_id)
);

CREATE UNIQUE INDEX ebay_seller_setup_request_once
  ON public.ebay_seller_setup_operations (user_id, environment, seller_account_id, request_hash);

ALTER TABLE public.ebay_seller_setup_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ebay_seller_setup_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ebay_seller_setup_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ebay_seller_setup_locks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ebay_seller_setup_operations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ebay_seller_setup_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ebay_seller_setup_operations TO service_role;
GRANT ALL ON TABLE public.ebay_seller_setup_locks TO service_role;

CREATE FUNCTION public.claim_ebay_seller_setup_operation(
  p_user_id uuid, p_environment text, p_seller_account_id text,
  p_operation_key text, p_request_hash text, p_lease_seconds integer DEFAULT 600
)
RETURNS TABLE (claim_status text, cached_result jsonb, lease_generation bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_expiry timestamptz;
  v_generation bigint;
  v_operation public.ebay_seller_setup_operations%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_environment IS NULL OR p_environment NOT IN ('PRODUCTION', 'SANDBOX')
    OR p_seller_account_id IS NULL OR p_seller_account_id !~ '^[0-9a-f]{64}$'
    OR p_operation_key IS NULL OR p_operation_key !~ '^[a-zA-Z0-9-]{12,64}$'
    OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$'
    OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 900 THEN
    RAISE EXCEPTION 'Invalid eBay seller setup claim parameters';
  END IF;
  v_expiry := v_now + make_interval(secs => p_lease_seconds);

  INSERT INTO public.ebay_seller_setup_locks AS l
    (user_id, environment, seller_account_id, operation_key, lease_expires_at, lease_generation)
  VALUES (p_user_id, p_environment, p_seller_account_id, p_operation_key, v_expiry, 1)
  ON CONFLICT (user_id, environment, seller_account_id) DO UPDATE
    SET operation_key = EXCLUDED.operation_key,
        lease_expires_at = EXCLUDED.lease_expires_at,
        lease_generation = l.lease_generation + 1
    WHERE l.lease_expires_at <= v_now
  RETURNING l.lease_generation INTO v_generation;

  IF v_generation IS NULL THEN
    RETURN QUERY SELECT 'BUSY'::text, NULL::jsonb, NULL::bigint;
    RETURN;
  END IF;

  SELECT * INTO v_operation FROM public.ebay_seller_setup_operations AS o
  WHERE o.user_id = p_user_id AND o.environment = p_environment
    AND o.seller_account_id = p_seller_account_id AND o.request_hash = p_request_hash
  FOR UPDATE;
  IF FOUND AND v_operation.operation_key <> p_operation_key THEN
    UPDATE public.ebay_seller_setup_locks SET lease_expires_at = v_now
    WHERE user_id = p_user_id AND environment = p_environment AND seller_account_id = p_seller_account_id
      AND operation_key = p_operation_key AND lease_generation = v_generation;
    IF v_operation.status = 'COMPLETED' THEN
      RETURN QUERY SELECT 'COMPLETED'::text, v_operation.result, v_operation.lease_generation;
    ELSE
      RETURN QUERY SELECT 'RECOVERY_REQUIRED'::text, NULL::jsonb, NULL::bigint;
    END IF;
    RETURN;
  END IF;

  SELECT * INTO v_operation FROM public.ebay_seller_setup_operations AS o
  WHERE o.user_id = p_user_id AND o.environment = p_environment AND o.operation_key = p_operation_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_operation.seller_account_id <> p_seller_account_id OR v_operation.request_hash <> p_request_hash THEN
      UPDATE public.ebay_seller_setup_locks SET lease_expires_at = v_now
      WHERE user_id = p_user_id AND environment = p_environment AND seller_account_id = p_seller_account_id
        AND operation_key = p_operation_key AND lease_generation = v_generation;
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::jsonb, NULL::bigint;
      RETURN;
    END IF;
    IF v_operation.status = 'COMPLETED' THEN
      UPDATE public.ebay_seller_setup_locks SET lease_expires_at = v_now
      WHERE user_id = p_user_id AND environment = p_environment AND seller_account_id = p_seller_account_id
        AND operation_key = p_operation_key AND lease_generation = v_generation;
      RETURN QUERY SELECT 'COMPLETED'::text, v_operation.result, v_operation.lease_generation;
      RETURN;
    END IF;
    IF v_operation.status IN ('IN_PROGRESS', 'FAILED') THEN
      UPDATE public.ebay_seller_setup_operations
      SET lease_expires_at = v_expiry, lease_generation = v_generation, updated_at = v_now
      WHERE user_id = p_user_id AND environment = p_environment AND operation_key = p_operation_key;
      RETURN QUERY SELECT 'RECONCILE'::text, NULL::jsonb, v_generation;
      RETURN;
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.ebay_seller_setup_operations AS unresolved
      WHERE unresolved.user_id = p_user_id
        AND unresolved.environment = p_environment
        AND unresolved.seller_account_id = p_seller_account_id
        AND unresolved.status IN ('IN_PROGRESS', 'FAILED')
    ) THEN
      UPDATE public.ebay_seller_setup_locks SET lease_expires_at = v_now
      WHERE user_id = p_user_id AND environment = p_environment AND seller_account_id = p_seller_account_id
        AND operation_key = p_operation_key AND lease_generation = v_generation;
      RETURN QUERY SELECT 'RECOVERY_REQUIRED'::text, NULL::jsonb, NULL::bigint;
      RETURN;
    END IF;
    INSERT INTO public.ebay_seller_setup_operations
      (user_id, environment, seller_account_id, operation_key, request_hash, status, lease_expires_at, lease_generation)
    VALUES (p_user_id, p_environment, p_seller_account_id, p_operation_key, p_request_hash,
      'IN_PROGRESS', v_expiry, v_generation);
  END IF;

  UPDATE public.ebay_seller_setup_operations
  SET lease_expires_at = v_expiry, lease_generation = v_generation, updated_at = v_now
  WHERE user_id = p_user_id AND environment = p_environment AND operation_key = p_operation_key;
  RETURN QUERY SELECT 'CLAIMED'::text, NULL::jsonb, v_generation;
END;
$$;

CREATE FUNCTION public.finish_ebay_seller_setup_operation(
  p_user_id uuid, p_environment text, p_seller_account_id text,
  p_operation_key text, p_request_hash text, p_lease_generation bigint,
  p_status text, p_result jsonb DEFAULT '{}'::jsonb
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_rows integer;
  v_lock public.ebay_seller_setup_locks%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_environment IS NULL OR p_environment NOT IN ('PRODUCTION', 'SANDBOX')
    OR p_seller_account_id IS NULL OR p_seller_account_id !~ '^[0-9a-f]{64}$'
    OR p_operation_key IS NULL OR p_operation_key !~ '^[a-zA-Z0-9-]{12,64}$'
    OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$'
    OR p_lease_generation IS NULL OR p_lease_generation < 1
    OR p_status IS NULL OR p_status NOT IN ('COMPLETED', 'FAILED') OR p_result IS NULL
    OR jsonb_typeof(p_result) <> 'object'
    OR p_result::text ~* '(access.?token|refresh.?token|credential|authorization)' THEN
    RAISE EXCEPTION 'Invalid eBay seller setup completion';
  END IF;

  SELECT * INTO v_lock FROM public.ebay_seller_setup_locks AS l
  WHERE l.user_id = p_user_id AND l.environment = p_environment
    AND l.seller_account_id = p_seller_account_id
  FOR UPDATE;
  IF NOT FOUND OR v_lock.operation_key <> p_operation_key
    OR v_lock.lease_generation <> p_lease_generation OR v_lock.lease_expires_at <= v_now THEN
    RETURN false;
  END IF;

  UPDATE public.ebay_seller_setup_operations AS o
  SET status = p_status,
      result = CASE WHEN p_status = 'COMPLETED' THEN p_result ELSE '{}'::jsonb END,
      updated_at = v_now
  FROM public.ebay_seller_setup_locks AS l
  WHERE o.user_id = p_user_id AND o.environment = p_environment
    AND o.seller_account_id = p_seller_account_id AND o.operation_key = p_operation_key
    AND o.request_hash = p_request_hash AND o.lease_generation = p_lease_generation
    AND o.status = 'IN_PROGRESS' AND o.lease_expires_at > v_now
    AND l.user_id = p_user_id AND l.environment = p_environment
    AND l.seller_account_id = p_seller_account_id AND l.operation_key = p_operation_key
    AND l.lease_generation = p_lease_generation AND l.lease_expires_at > v_now;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 1 THEN
    UPDATE public.ebay_seller_setup_locks SET lease_expires_at = v_now
    WHERE user_id = p_user_id AND environment = p_environment
      AND seller_account_id = p_seller_account_id AND operation_key = p_operation_key
      AND lease_generation = p_lease_generation;
  END IF;
  RETURN v_rows = 1;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ebay_seller_setup_operation(uuid, text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_ebay_seller_setup_operation(uuid, text, text, text, text, bigint, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ebay_seller_setup_operation(uuid, text, text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_ebay_seller_setup_operation(uuid, text, text, text, text, bigint, text, jsonb) TO service_role;
