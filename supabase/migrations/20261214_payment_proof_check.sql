-- Automatic check of the proof of payment a tenant attaches to a rent report or a bill-share report.
-- Filled by the verify-payment-proof edge function (service role); RLS is not changed.
alter table public.rent_payment_reports
  add column if not exists proof_check_status text,
  add column if not exists proof_check_note text,
  add column if not exists proof_checked_at timestamptz;
alter table public.payment_reports
  add column if not exists proof_check_status text,
  add column if not exists proof_check_note text,
  add column if not exists proof_checked_at timestamptz;

alter table public.rent_payment_reports drop constraint if exists rent_payment_reports_proof_check_status_check;
alter table public.rent_payment_reports add constraint rent_payment_reports_proof_check_status_check
  check (proof_check_status is null or proof_check_status in ('ok','missing_proof','amount_mismatch','date_mismatch','unreadable'));
alter table public.payment_reports drop constraint if exists payment_reports_proof_check_status_check;
alter table public.payment_reports add constraint payment_reports_proof_check_status_check
  check (proof_check_status is null or proof_check_status in ('ok','missing_proof','amount_mismatch','date_mismatch','unreadable'));
