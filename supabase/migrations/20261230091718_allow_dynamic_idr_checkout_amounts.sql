-- Let USD subscription prices convert to a changing whole-IDR checkout amount.
-- Existing IDR payment rows remain unchanged.
alter table public.payments
  drop constraint if exists payments_amount_idr_check,
  drop constraint if exists payments_plan_amount_check;

alter table public.payments
  add constraint payments_amount_idr_positive_check
  check (amount_idr > 0);

-- Preserve the actual source observation date alongside each FX snapshot.
alter table public.payments
  add column if not exists exchange_rate_date date,
  add column if not exists exchange_rate_source text;
