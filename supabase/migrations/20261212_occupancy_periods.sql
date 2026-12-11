-- The bill occupancy factor becomes a set of PERIODS per tenant: [date_from, date_to] -> factor.
-- date_to NULL = open-ended. factor may now be 0 (present but not paying a share, e.g. away).
-- Every day of a bill uses the factor of the period that contains that day (app.js factorForDay);
-- a day inside the tenant's stay with no period is NOT guessed: the app refuses to allocate it.
-- Safe to re-run: the data changes only happen while the old column effective_from still exists.
-- Rows are never deleted by this script; previously saved bill_allocations are not touched.
begin;

-- 1) factor >= 0. The old check was created inline, so Postgres named it by default:
--    tenant_bill_occupancy_factors_factor_check
alter table public.tenant_bill_occupancy_factors drop constraint if exists tenant_bill_occupancy_factors_factor_check;
alter table public.tenant_bill_occupancy_factors drop constraint if exists tenant_bill_occupancy_factors_factor_nonneg_check;
alter table public.tenant_bill_occupancy_factors add constraint tenant_bill_occupancy_factors_factor_nonneg_check check (factor >= 0);

-- 2) date_to column, backfill (old history -> closed periods), rename effective_from -> date_from.
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'tenant_bill_occupancy_factors' and column_name = 'effective_from') then
    alter table public.tenant_bill_occupancy_factors add column if not exists date_to date;
    -- Each old row ran until the day before the next one started; the last row stays open (NULL).
    update public.tenant_bill_occupancy_factors f
       set date_to = n.next_from - 1
      from (select id, lead(effective_from) over (partition by tenant_id order by effective_from) as next_from
              from public.tenant_bill_occupancy_factors) n
     where n.id = f.id and n.next_from is not null;
    alter table public.tenant_bill_occupancy_factors rename column effective_from to date_from;
  end if;
end $$;
alter table public.tenant_bill_occupancy_factors add column if not exists date_to date;

-- 3) date_to >= date_from, and the unique constraint on the renamed column (explicit name).
alter table public.tenant_bill_occupancy_factors drop constraint if exists tenant_bill_occupancy_factors_dates_check;
alter table public.tenant_bill_occupancy_factors add constraint tenant_bill_occupancy_factors_dates_check
  check (date_to is null or date_to >= date_from);
alter table public.tenant_bill_occupancy_factors drop constraint if exists tenant_bill_occupancy_factors_tenant_id_effective_from_key;
alter table public.tenant_bill_occupancy_factors drop constraint if exists tenant_bill_occupancy_factors_tenant_id_date_from_key;
alter table public.tenant_bill_occupancy_factors add constraint tenant_bill_occupancy_factors_tenant_id_date_from_key unique (tenant_id, date_from);

-- RLS policies (20261211) only reference tenant_id, not the date column, so they keep working unchanged.

-- 4) Audit: every insert / update / delete of a period is logged (same trigger the other tables use).
drop trigger if exists audit_tenant_bill_occupancy_factors on public.tenant_bill_occupancy_factors;
create trigger audit_tenant_bill_occupancy_factors after insert or update or delete on public.tenant_bill_occupancy_factors
  for each row execute function public.write_audit_log();

-- 5) Housemates' occupancy now carries periods with 'to' as well (return type unchanged, body changes;
--    dropped and recreated with the same grants as 20261211).
drop function if exists public.my_housemates_occupancy();
create function public.my_housemates_occupancy()
returns table(property_id uuid, move_in_date date, expected_move_out_date date, actual_move_out_date date, bill_occupancy_factor numeric, factor_history jsonb)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select t.property_id, t.move_in_date, t.expected_move_out_date, t.actual_move_out_date, t.bill_occupancy_factor,
    coalesce((select jsonb_agg(jsonb_build_object('from', f.date_from, 'to', f.date_to, 'factor', f.factor) order by f.date_from)
              from public.tenant_bill_occupancy_factors f where f.tenant_id = t.id), '[]'::jsonb) as factor_history
  from tenants t
  where current_tenant_id() is not null
    and t.property_id = (select me.property_id from tenants me where me.id = current_tenant_id())
    and t.id <> current_tenant_id()
    and t.rent_amount > 0;
$function$;
revoke all on function public.my_housemates_occupancy() from public;
grant execute on function public.my_housemates_occupancy() to authenticated;

commit;
