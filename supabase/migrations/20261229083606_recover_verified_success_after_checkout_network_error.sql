CREATE OR REPLACE FUNCTION public.process_midtrans_notification(
  p_order_id text,
  p_event_key text,
  p_transaction_status text,
  p_transaction_id text,
  p_payment_type text,
  p_fraud_status text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_payment public.payments%rowtype;
  v_event_id uuid;
  v_next_status text;
  v_apply boolean := false;
  v_grant_access boolean := false;
  v_revoke_access boolean := false;
  v_fraud text;
BEGIN
  IF coalesce(p_order_id, '') = '' OR coalesce(p_event_key, '') = ''
     OR coalesce(p_transaction_status, '') = '' THEN
    RAISE EXCEPTION 'Missing payment notification identifiers';
  END IF;

  INSERT INTO public.payment_webhook_events(provider, event_key, order_id, event_type)
  VALUES ('midtrans', p_event_key, p_order_id, lower(p_transaction_status))
  ON CONFLICT (event_key) DO NOTHING
  RETURNING id INTO v_event_id;

  IF v_event_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_payment
  FROM public.payments
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment order not found';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE id = v_payment.user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment owner profile not found';
  END IF;

  v_next_status := v_payment.status;
  v_fraud := lower(coalesce(nullif(p_fraud_status, ''), 'accept'));

  CASE lower(p_transaction_status)
    WHEN 'settlement', 'capture' THEN
      IF v_fraud = 'accept' THEN
        IF v_payment.status = 'pending' THEN
          v_next_status := 'paid';
          v_apply := true;
          v_grant_access := true;
        ELSIF v_payment.status = 'paid' THEN
          v_next_status := 'paid';
          v_apply := true;
        ELSIF v_payment.status = 'failed'
          AND coalesce(v_payment.provider_status, '') IN (
            'checkout_network_error',
            'checkout_creation_failed'
          ) THEN
          -- Recover a locally failed checkout only when Midtrans' verified
          -- status confirms that this exact order was actually paid.
          v_next_status := 'paid';
          v_apply := true;
          v_grant_access := true;
        END IF;
      ELSIF v_fraud = 'deny' AND v_payment.status = 'pending' THEN
        v_next_status := 'failed';
        v_apply := true;
      END IF;

    WHEN 'pending' THEN
      IF v_payment.status = 'pending' THEN
        v_next_status := 'pending';
        v_apply := true;
      END IF;

    WHEN 'expire' THEN
      IF v_payment.status = 'pending' THEN
        v_next_status := 'expired';
        v_apply := true;
      END IF;

    WHEN 'cancel' THEN
      IF v_payment.status IN ('pending', 'paid', 'partially_refunded') THEN
        v_next_status := 'cancelled';
        v_apply := true;
        v_revoke_access := v_payment.status IN ('paid', 'partially_refunded');
      END IF;

    WHEN 'deny' THEN
      IF v_payment.status = 'pending' THEN
        v_next_status := 'failed';
        v_apply := true;
      ELSIF v_payment.status IN ('paid', 'partially_refunded') THEN
        -- Midtrans can report a settlement reversal as deny.
        v_next_status := 'failed';
        v_apply := true;
        v_revoke_access := true;
      END IF;

    WHEN 'failure' THEN
      IF v_payment.status = 'pending' THEN
        v_next_status := 'failed';
        v_apply := true;
      END IF;

    WHEN 'partial_refund' THEN
      IF v_payment.status IN ('paid', 'partially_refunded') THEN
        v_next_status := 'partially_refunded';
        v_apply := true;
      END IF;

    WHEN 'refund' THEN
      IF v_payment.status IN ('paid', 'partially_refunded') THEN
        v_next_status := 'refunded';
        v_apply := true;
        v_revoke_access := true;
      END IF;

    WHEN 'partial_chargeback', 'chargeback' THEN
      IF v_payment.status IN ('paid', 'partially_refunded') THEN
        v_next_status := 'chargeback';
        v_apply := true;
        v_revoke_access := true;
      END IF;

    WHEN 'authorize' THEN
      IF v_payment.status = 'pending' THEN
        v_apply := true;
      END IF;

    ELSE
      -- Unknown future Midtrans statuses are recorded for audit but do not
      -- grant access or alter an existing payment state.
      v_apply := false;
  END CASE;

  IF v_apply THEN
    UPDATE public.payments
       SET status = v_next_status,
           provider_transaction_id = coalesce(p_transaction_id, provider_transaction_id),
           provider_status = lower(p_transaction_status),
           payment_type = coalesce(p_payment_type, payment_type),
           paid_at = CASE
             WHEN v_grant_access THEN coalesce(paid_at, now())
             ELSE paid_at
           END,
           updated_at = now()
     WHERE id = v_payment.id;
  END IF;

  IF v_grant_access THEN
    UPDATE public.subscriptions
       SET status = 'expired',
           updated_at = now()
     WHERE user_id = v_payment.user_id
       AND status = 'active';

    INSERT INTO public.subscriptions(
      user_id, plan, status, provider, current_period_start, current_period_end
    )
    VALUES (
      v_payment.user_id, v_payment.plan, 'active', 'midtrans', now(), now() + interval '30 days'
    )
    RETURNING id INTO v_payment.subscription_id;

    UPDATE public.payments
       SET subscription_id = v_payment.subscription_id
     WHERE id = v_payment.id;

  ELSIF v_revoke_access THEN
    IF v_payment.subscription_id IS NOT NULL THEN
      UPDATE public.subscriptions
         SET status = 'cancelled',
             cancelled_at = coalesce(cancelled_at, now()),
             updated_at = now()
       WHERE id = v_payment.subscription_id
         AND user_id = v_payment.user_id
         AND status = 'active';
    END IF;
  END IF;

  PERFORM public.reconcile_user_subscription(v_payment.user_id);

  RETURN v_apply;
END;
$function$;
