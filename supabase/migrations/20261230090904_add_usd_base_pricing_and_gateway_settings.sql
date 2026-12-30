-- USD list pricing with IDR settlement through Midtrans.
-- This migration was already applied remotely as version 20261230090904.
-- Keep legacy payment rows' base currency NULL: those transactions were originally IDR.
alter table public.payments
  add column if not exists base_currency text,
  add column if not exists base_amount_minor integer,
  add column if not exists exchange_rate numeric(18,8);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'payments_base_currency_usd_check' and conrelid = 'public.payments'::regclass) then
    alter table public.payments
      add constraint payments_base_currency_usd_check
      check (base_currency is null or base_currency = 'USD');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'payments_base_amount_minor_positive_check' and conrelid = 'public.payments'::regclass) then
    alter table public.payments
      add constraint payments_base_amount_minor_positive_check
      check (base_amount_minor is null or base_amount_minor > 0);
  end if;
end $$;

create table if not exists public.payment_provider_settings (
  provider text primary key check (provider in ('midtrans','paypal')),
  enabled boolean not null default false,
  currency text not null,
  updated_at timestamptz not null default now()
);

alter table public.payment_provider_settings enable row level security;
revoke all on public.payment_provider_settings from public, anon, authenticated;
grant all on public.payment_provider_settings to service_role;

drop policy if exists "deny direct client access to payment provider settings" on public.payment_provider_settings;
create policy "deny direct client access to payment provider settings"
  on public.payment_provider_settings
  for all to anon, authenticated
  using (false) with check (false);

insert into public.payment_provider_settings(provider, enabled, currency)
values ('midtrans', true, 'IDR'), ('paypal', false, 'USD')
on conflict (provider) do update set
  enabled = case
    when excluded.provider = 'paypal' then false
    else public.payment_provider_settings.enabled
  end,
  currency = excluded.currency,
  updated_at = now();
