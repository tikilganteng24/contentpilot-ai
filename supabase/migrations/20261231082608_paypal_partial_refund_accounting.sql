alter table public.payments
  add column if not exists refunded_amount_minor integer not null default 0;

alter table public.payments
  add constraint payments_refunded_amount_minor_check
  check (refunded_amount_minor >= 0 and (amount_minor is null or refunded_amount_minor <= amount_minor));

create or replace function public.process_paypal_refund_event(
  p_order_id text,
  p_event_key text,
  p_event_type text,
  p_refund_id text,
  p_refund_amount_minor integer
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_payment public.payments%rowtype;
  v_event_id uuid;
  v_new_refunded integer;
  v_new_status text;
  v_revoke boolean := false;
begin
  if coalesce(p_order_id,'') = '' or coalesce(p_event_key,'') = ''
     or coalesce(p_event_type,'') = '' or coalesce(p_refund_id,'') = '' then
    raise exception 'Missing PayPal refund identifiers';
  end if;

  if p_refund_amount_minor is null or p_refund_amount_minor <= 0 then
    raise exception 'Invalid PayPal refund amount';
  end if;

  insert into public.payment_webhook_events(provider,event_key,order_id,event_type)
  values ('paypal',p_event_key,p_order_id,lower(p_event_type))
  on conflict (event_key) do nothing
  returning id into v_event_id;

  if v_event_id is null then return false; end if;

  select * into v_payment
  from public.payments
  where provider='paypal' and provider_order_id=p_order_id
  for update;

  if not found then raise exception 'PayPal order not found'; end if;
  if v_payment.currency <> 'USD' or v_payment.amount_currency <> 'USD'
     or v_payment.amount_minor is null or v_payment.amount_minor <= 0 then
    raise exception 'PayPal payment amount or currency is invalid';
  end if;

  if exists (
    select 1 from public.payment_webhook_events
    where provider='paypal'
      and order_id=p_order_id
      and event_type='paypal_refund_amount:' || p_refund_id
      and event_key <> p_event_key
  ) then
    return false;
  end if;

  v_new_refunded := v_payment.refunded_amount_minor + p_refund_amount_minor;
  if v_new_refunded > v_payment.amount_minor then
    raise exception 'Cumulative PayPal refunds exceed original payment';
  end if;

  v_new_status := case
    when v_new_refunded = v_payment.amount_minor then 'refunded'
    else 'partially_refunded'
  end;
  v_revoke := v_new_status = 'refunded';

  update public.payments
  set refunded_amount_minor=v_new_refunded,
      status=v_new_status,
      provider_status=lower(p_event_type),
      updated_at=now()
  where id=v_payment.id;

  insert into public.payment_webhook_events(provider,event_key,order_id,event_type)
  values ('paypal', 'paypal-refund-id:' || p_refund_id, p_order_id, 'paypal_refund_amount:' || p_refund_id)
  on conflict (event_key) do nothing;

  if v_revoke and v_payment.subscription_id is not null then
    update public.subscriptions
    set status='cancelled',
        cancelled_at=coalesce(cancelled_at,now()),
        updated_at=now()
    where id=v_payment.subscription_id
      and user_id=v_payment.user_id
      and status='active';
  end if;

  perform public.reconcile_user_subscription(v_payment.user_id);
  return true;
end;
$function$;

revoke all on function public.process_paypal_refund_event(text,text,text,text,integer) from public, anon, authenticated;
grant execute on function public.process_paypal_refund_event(text,text,text,text,integer) to service_role;
