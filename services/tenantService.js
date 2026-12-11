// services/tenantService.js
// Maps the app's camelCase tenant shape (fullName, propertyId, roomId,
// moveInDate, expectedMoveOutDate, actualMoveOutDate, rentAmount,
// rentFrequency, paymentDay, notes, phone, email, excludedBillTypes,
// billOccupancyFactor) to/from `tenants`. excludedBillTypes lists bill types
// (matching bills.type, e.g. 'gas') this tenant does not pay a share of —
// see computeAllocationRows in app.js, which redirects their share to the
// admin instead. billOccupancyFactor is how many people this tenant
// represents for the 'occupancy' allocation method (1.0 = one person, 2.0 =
// a couple, etc.) — see computeOccupancyFactorAllocationRows in app.js.
import { supabase } from '../lib/supabaseClient.js';
import { removeById } from '../lib/db.js';
import { getCurrentUserId } from '../lib/auth.js';

function fromRow(row) {
  const t = {
    id: row.id,
    fullName: row.full_name,
    paymentReference: row.payment_reference || null,
    propertyId: row.property_id,
    roomId: row.room_id,
    moveInDate: row.move_in_date,
    rentAmount: Number(row.rent_amount) || 0,
    rentFrequency: row.rent_frequency,
    paymentDay: row.payment_day,
    excludedBillTypes: Array.isArray(row.excluded_bill_types) ? row.excluded_bill_types : [],
    billOccupancyFactor: Number(row.bill_occupancy_factor) || 1,
    isActive: row.is_active !== false
  };
  if (row.phone) t.phone = row.phone;
  if (row.email) t.email = row.email;
  if (row.expected_move_out_date) t.expectedMoveOutDate = row.expected_move_out_date;
  if (row.actual_move_out_date) t.actualMoveOutDate = row.actual_move_out_date;
  if (row.notes) t.notes = row.notes;
  // Idempotency guard for the move-out bond settlement (auto-deduct outstanding rent/bills
  // from the bond): set the first time it runs for this tenant so it never re-runs on its own
  // on a later save. Null/absent = not settled yet. See processMoveOutBondSettlement in app.js.
  t.moveOutSettledAt = row.move_out_settled_at || null;
  t.authUserId = row.auth_user_id || null;
  t.welcomeSeenAt = row.welcome_seen_at || null; // null = show the new-tenant welcome guide
  // Move-in photos window: staff can extend it (last day the tenant may upload); once it has closed
  // the tenant asks for more days. Not part of toRow — only the two functions below write these.
  t.moveInPhotosExtendedUntil = row.move_in_photos_extended_until || null;
  t.moveInPhotosExtensionRequestedAt = row.move_in_photos_extension_requested_at || null;
  // Room items checklist: { itemId: { d: delivered date, r: returned date } } — staff write it, see setRoomItemsCheck.
  t.roomItemsCheck = (row.room_items_check && typeof row.room_items_check === 'object') ? row.room_items_check : {};
  return t;
}

function toRow(t) {
  return {
    full_name: t.fullName,
    phone: t.phone || null,
    email: t.email || null,
    property_id: t.propertyId,
    room_id: t.roomId,
    move_in_date: t.moveInDate,
    expected_move_out_date: t.expectedMoveOutDate || null,
    actual_move_out_date: t.actualMoveOutDate || null,
    rent_amount: t.rentAmount,
    rent_frequency: t.rentFrequency,
    payment_day: t.paymentDay,
    notes: t.notes || null,
    excluded_bill_types: Array.isArray(t.excludedBillTypes) ? t.excludedBillTypes : [],
    bill_occupancy_factor: (typeof t.billOccupancyFactor === 'number' && t.billOccupancyFactor > 0) ? t.billOccupancyFactor : 1,
    is_active: t.isActive !== false
  };
}

export async function getAll() {
  const { data, error } = await supabase.from('tenants').select('*').order('created_at', { ascending: true });
  if (error) throw error;
  const list = data.map(fromRow);
  // Dated bill occupancy factors, loaded in one query and attached as factorHistory (sorted by date).
  // Empty = no history: callers fall back to billOccupancyFactor (see factorForDay in app.js).
  const ids = list.map(function (t) { return t.id; });
  const byTenant = {};
  if (ids.length) {
    const { data: hist, error: hErr } = await supabase.from('tenant_bill_occupancy_factors')
      .select('tenant_id, factor, effective_from').in('tenant_id', ids).order('effective_from', { ascending: true });
    if (hErr) throw hErr;
    (hist || []).forEach(function (h) {
      (byTenant[h.tenant_id] = byTenant[h.tenant_id] || []).push({ from: h.effective_from, factor: Number(h.factor) });
    });
  }
  list.forEach(function (t) { t.factorHistory = byTenant[t.id] || []; });
  return list;
}

export async function create(t) {
  const userId = await getCurrentUserId();
  const row = toRow(t);
  row.user_id = userId;
  const { data, error } = await supabase.from('tenants').insert(row).select().single();
  if (error) throw error;
  return fromRow(data);
}

export async function update(id, t) {
  const { data, error } = await supabase.from('tenants').update(toRow(t)).eq('id', id).select().single();
  if (error) throw error;
  return fromRow(data);
}

// Staff: set the bill occupancy factor that applies from `effectiveFrom` (YYYY-MM-DD) onwards. Upserts
// one history row per (tenant, date), then keeps tenants.bill_occupancy_factor equal to the factor of the
// latest-effective row. Returns the tenant's full history [{from, factor}] sorted by date.
export async function setOccupancyFactorFrom(tenantId, factor, effectiveFrom) {
  const { error } = await supabase.from('tenant_bill_occupancy_factors')
    .upsert({ tenant_id: tenantId, factor: factor, effective_from: effectiveFrom }, { onConflict: 'tenant_id,effective_from' });
  if (error) throw error;
  const { data, error: selErr } = await supabase.from('tenant_bill_occupancy_factors')
    .select('factor, effective_from').eq('tenant_id', tenantId).order('effective_from', { ascending: true });
  if (selErr) throw selErr;
  const history = (data || []).map(function (h) { return { from: h.effective_from, factor: Number(h.factor) }; });
  if (history.length) {
    const { error: updErr } = await supabase.from('tenants')
      .update({ bill_occupancy_factor: history[history.length - 1].factor }).eq('id', tenantId);
    if (updErr) throw updErr;
  }
  return history;
}

export async function remove(id) {
  return removeById('tenants', id);
}

// Lets a logged-in TENANT set only their own actual_move_out_date (when starting the move-out
// process from "My Bond") — tenants have no UPDATE grant on `tenants` under RLS, so this goes
// through the narrow SECURITY DEFINER function set_own_actual_move_out_date, which only ever
// touches that one column on the caller's own row (current_tenant_id()).
export async function setOwnActualMoveOutDate(date) {
  const { error } = await supabase.rpc('set_own_actual_move_out_date', { p_date: date });
  if (error) throw error;
}

// Staff: let a tenant upload move-in photos until `untilDate` (YYYY-MM-DD); clears their pending request.
export async function setMoveInPhotosExtension(id, untilDate) {
  const { data, error } = await supabase.from('tenants')
    .update({ move_in_photos_extended_until: untilDate, move_in_photos_extension_requested_at: null })
    .eq('id', id).select().single();
  if (error) throw error;
  return fromRow(data);
}

// Tenant: ask for more days once the move-in photos window has closed (SECURITY DEFINER RPC — tenants
// have no UPDATE grant on `tenants`); it also notifies the property's administrators.
export async function requestMoveInPhotosExtension() {
  const { error } = await supabase.rpc('request_move_in_photos_extension');
  if (error) throw error;
}

// Stamps welcome_seen_at on the signed-in tenant's own row (SECURITY DEFINER RPC — tenants have
// no UPDATE grant on `tenants`), so the welcome guide isn't shown again.
export async function markOwnWelcomeSeen() {
  const { error } = await supabase.rpc('mark_own_welcome_seen');
  if (error) throw error;
}

// Tenant: the dates and bill factor of the OTHER tenants of their property (no names or contact details,
// SECURITY DEFINER RPC) — the move-out estimate needs to know how many people share the bills.
export async function getHousemateOccupancy() {
  const { data, error } = await supabase.rpc('my_housemates_occupancy');
  if (error) throw error;
  return (data || []).map(function (r) {
    return {
      id: null,
      propertyId: r.property_id,
      moveInDate: r.move_in_date,
      expectedMoveOutDate: r.expected_move_out_date || null,
      actualMoveOutDate: r.actual_move_out_date || null,
      billOccupancyFactor: Number(r.bill_occupancy_factor) || 1,
      factorHistory: Array.isArray(r.factor_history)
        ? r.factor_history.map(function (h) { return { from: h.from, factor: Number(h.factor) }; })
        : [],
      rentAmount: 1
    };
  });
}

// Staff: save which room items were handed to the tenant / returned by them.
export async function setRoomItemsCheck(id, check) {
  const { data, error } = await supabase.from('tenants').update({ room_items_check: check || {} }).eq('id', id).select().single();
  if (error) throw error;
  return fromRow(data);
}

// Tenant: leave (or clear, with an empty note) an observation about one item of their room. The
// administrator always has to review it (SECURITY DEFINER RPC — tenants can't update `tenants`).
export async function setOwnRoomItemNote(itemId, note) {
  const { error } = await supabase.rpc('set_own_room_item_note', { p_item_id: itemId, p_note: note || '' });
  if (error) throw error;
}
