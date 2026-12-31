do $$
declare
  v_def text;
  v_old text;
  v_new text;
begin
  select pg_get_functiondef('public.process_paypal_refund_event(text,text,text,text,integer)'::regprocedure)
    into v_def;
  v_old := $old$  if p_refund_amount_minor is null or p_refund_amount_minor <= 0 then
    raise exception 'Invalid PayPal refund amount';
  end if;$old$;
  v_new := $new$  if upper(p_event_type) <> 'PAYMENT.CAPTURE.REFUNDED' then
    raise exception 'Unsupported PayPal refund event type';
  end if;

  if p_refund_amount_minor is null or p_refund_amount_minor <= 0 then
    raise exception 'Invalid PayPal refund amount';
  end if;$new$;
  if position(v_old in v_def) = 0 then raise exception 'PayPal refund validation anchor not found'; end if;
  v_def := replace(v_def, v_old, v_new);

  v_old := $old$  if v_payment.currency <> 'USD' or v_payment.amount_currency <> 'USD'
     or v_payment.amount_minor is null or v_payment.amount_minor <= 0 then
    raise exception 'PayPal payment amount or currency is invalid';
  end if;$old$;
  v_new := $new$  if v_payment.currency <> 'USD' or v_payment.amount_currency <> 'USD'
     or v_payment.amount_minor is null or v_payment.amount_minor <= 0 then
    raise exception 'PayPal payment amount or currency is invalid';
  end if;
  if v_payment.status not in ('paid','partially_refunded') then
    raise exception 'PayPal payment is not in a refundable state';
  end if;$new$;
  if position(v_old in v_def) = 0 then raise exception 'PayPal refundable-state anchor not found'; end if;
  v_def := replace(v_def, v_old, v_new);
  execute v_def;

  select pg_get_functiondef('public.process_midtrans_notification(text,text,text,text,text,text,numeric)'::regprocedure)
    into v_def;
  v_old := $old$             when lower(p_transaction_status) in ('refund','chargeback') then coalesce(v_refund_amount, amount_idr)
             when lower(p_transaction_status) in ('partial_refund','partial_chargeback') then coalesce(v_refund_amount, refunded_amount_idr)$old$;
  v_new := $new$             when lower(p_transaction_status) in ('refund','chargeback') then greatest(coalesce(refunded_amount_idr,0), coalesce(v_refund_amount, amount_idr))
             when lower(p_transaction_status) in ('partial_refund','partial_chargeback') then greatest(coalesce(refunded_amount_idr,0), coalesce(v_refund_amount, refunded_amount_idr,0))$new$;
  if position(v_old in v_def) = 0 then raise exception 'Midtrans refund monotonicity anchor not found'; end if;
  v_def := replace(v_def, v_old, v_new);
  execute v_def;
end $$;
