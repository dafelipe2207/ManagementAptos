-- The bill occupancy factor (how many people a tenant represents when splitting shared bills) is now
-- dated: a tenant can be 2.0 from 1 Jan and 1.0 from 15 Mar, and each day of a bill uses the factor in
-- force that day (app.js factorForDay). tenants.bill_occupancy_factor stays as the "current" value
-- (the latest-effective factor, kept in sync by tenantService.setOccupancyFactorFrom) so older code
-- keeps working.
create table if not exists public.tenant_bill_occupancy_factors (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  factor numeric not null check (factor > 0),
  effective_from date not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, effective_from)
);

-- Seed the history with each tenant's current factor, effective from their move-in date.
insert into public.tenant_bill_occupancy_factors (tenant_id, factor, effective_from)
select t.id, t.bill_occupancy_factor, t.move_in_date
from public.tenants t
where t.bill_occupancy_factor > 0 and t.move_in_date is not null
on conflict do nothing;

alter table public.tenant_bill_occupancy_factors enable row level security;
create policy tenant_bill_occupancy_factors_staff_select on public.tenant_bill_occupancy_factors for select
  using (exists (select 1 from public.tenants t where t.id = tenant_bill_occupancy_factors.tenant_id and can_manage_property(t.property_id)));
create policy tenant_bill_occupancy_factors_staff_insert on public.tenant_bill_occupancy_factors for insert
  with check (exists (select 1 from public.tenants t where t.id = tenant_bill_occupancy_factors.tenant_id and can_manage_property(t.property_id)));
create policy tenant_bill_occupancy_factors_staff_update on public.tenant_bill_occupancy_factors for update
  using (exists (select 1 from public.tenants t where t.id = tenant_bill_occupancy_factors.tenant_id and can_manage_property(t.property_id)))
  with check (exists (select 1 from public.tenants t where t.id = tenant_bill_occupancy_factors.tenant_id and can_manage_property(t.property_id)));
create policy tenant_bill_occupancy_factors_staff_delete on public.tenant_bill_occupancy_factors for delete
  using (exists (select 1 from public.tenants t where t.id = tenant_bill_occupancy_factors.tenant_id and can_manage_property(t.property_id)));
-- A tenant can read their own history (housemates' history comes through my_housemates_occupancy()).
create policy tenant_bill_occupancy_factors_tenant_select on public.tenant_bill_occupancy_factors for select
  using (tenant_id = (select current_tenant_id()));
grant select, insert, update, delete on public.tenant_bill_occupancy_factors to authenticated;

-- Housemates' occupancy now also carries each one's factor history (return type changes -> drop first).
drop function if exists public.my_housemates_occupancy();
create function public.my_housemates_occupancy()
returns table(property_id uuid, move_in_date date, expected_move_out_date date, actual_move_out_date date, bill_occupancy_factor numeric, factor_history jsonb)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select t.property_id, t.move_in_date, t.expected_move_out_date, t.actual_move_out_date, t.bill_occupancy_factor,
    coalesce((select jsonb_agg(jsonb_build_object('from', f.effective_from, 'factor', f.factor) order by f.effective_from)
              from public.tenant_bill_occupancy_factors f where f.tenant_id = t.id), '[]'::jsonb) as factor_history
  from tenants t
  where current_tenant_id() is not null
    and t.property_id = (select me.property_id from tenants me where me.id = current_tenant_id())
    and t.id <> current_tenant_id()
    and t.rent_amount > 0;
$function$;
revoke all on function public.my_housemates_occupancy() from public;
grant execute on function public.my_housemates_occupancy() to authenticated;
