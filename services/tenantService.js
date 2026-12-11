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
  // Bill occupancy periods [{id, from, to, factor}] (to = null: open-ended), loaded in one query and
  // attached as factorHistory (sorted by from). A day with no period has NO factor (factorForDay in app.js).
  const ids = list.map(function (t) { return t.id; });
  const byTenant = {};
  if (ids.length) {
    const { data: hist, error: hErr } = await supabase.from('tenant_bill_occupancy_factors')
      .select('id, tenant_id, factor, date_from, date_to').in('tenant_id', ids).order('date_from', { ascending: true });
    if (hErr) throw hErr;
    (hist || []).forEach(function (h) {
      (byTenant[h.tenant_id] = byTenant[h.tenant_id] || []).push(periodFromRow(h));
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

function periodFromRow(h) {
  return { id: h.id, from: h.date_from, to: h.date_to || null, factor: Number(h.factor) };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
function isIsoDate(s) {
  return typeof s === 'string' && ISO_DATE.test(s) && !isNaN(new Date(s + 'T00:00:00Z').getTime());
}
function periodLabel(p) {
  return p.from + ' to ' + (p.to || 'open end') + ' (factor ' + p.factor + ')';
}

// Pure. periods = [{from, to, factor}] (YYYY-MM-DD; to = null/'' means open-ended). Returns an error
// string, or null when the list is valid: every from is a date, every to is empty or >= from, factor is a
// number >= 0, periods do not overlap (inclusive on both ends), and only the LAST period (by from) is open.
export function validatePeriods(periods) {
  const list = (periods || []).map(function (p) { return { from: p.from, to: p.to || null, factor: p.factor }; });
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!isIsoDate(p.from)) return 'Every period needs a valid From date.';
    if (p.to !== null && !isIsoDate(p.to)) return 'The To date of the period starting ' + p.from + ' is not a valid date.';
    if (p.to !== null && p.to < p.from) return 'The period starting ' + p.from + ' ends before it starts (' + p.to + ').';
    if (typeof p.factor !== 'number' || !isFinite(p.factor) || p.factor < 0) {
      return 'The factor of the period starting ' + p.from + ' must be a number, 0 or more.';
    }
  }
  list.sort(function (a, b) { return a.from < b.from ? -1 : a.from > b.from ? 1 : 0; });
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1], cur = list[i];
    if (prev.to === null) {
      return 'The period ' + periodLabel(prev) + ' has no end date but another period (' + periodLabel(cur) + ') starts after it. Only the last period can be open-ended.';
    }
    if (cur.from <= prev.to) {
      return 'The period ' + periodLabel(cur) + ' overlaps the period ' + periodLabel(prev) + '.';
    }
  }
  return null;
}

// Staff: save a tenant's occupancy periods. The form sends the FULL list [{id?, from, to, factor}].
// Rule (history is never lost):
//  - rows with an id are updated in place, rows without an id are inserted;
//  - a stored period missing from the list is deleted ONLY if it starts in the future (date_from > today,
//    so no bill can have used it); any other stored period is kept, and it still takes part in the overlap check;
//  - the list the database will end up with (sent + kept) is validated first with validatePeriods.
// Every insert/update/delete is recorded by the audit_tenant_bill_occupancy_factors trigger
// (write_audit_log, same as the other tables). tenants.bill_occupancy_factor is kept as the "current" factor
// (the period that contains today, else the latest period; never written when that factor is 0).
// Returns the tenant's full list [{id, from, to, factor}] sorted by from.
export async function savePeriods(tenantId, periods, todayIso) {
  const today = todayIso || new Date().toISOString().slice(0, 10);
  const sent = (periods || []).map(function (p) {
    return { id: p.id || null, from: p.from, to: p.to || null, factor: p.factor };
  });
  const { data: stored, error: selErr } = await supabase.from('tenant_bill_occupancy_factors')
    .select('id, factor, date_from, date_to').eq('tenant_id', tenantId);
  if (selErr) throw selErr;
  const sentIds = {};
  sent.forEach(function (p) { if (p.id) sentIds[p.id] = true; });
  const kept = [], toDelete = [];
  (stored || []).forEach(function (r) {
    if (sentIds[r.id]) return;
    if (r.date_from > today) toDelete.push(r.id); else kept.push(periodFromRow(r));
  });
  const err = validatePeriods(sent.concat(kept));
  if (err) throw new Error(err);

  for (const p of sent) {
    const row = { factor: p.factor, date_from: p.from, date_to: p.to };
    if (p.id) {
      const cur = (stored || []).find(function (r) { return r.id === p.id; });
      // Unchanged rows are not rewritten (an update would add a pointless audit entry).
      if (cur && cur.date_from === p.from && (cur.date_to || null) === p.to && Number(cur.factor) === p.factor) continue;
      const { error } = await supabase.from('tenant_bill_occupancy_factors').update(row).eq('id', p.id).eq('tenant_id', tenantId);
      if (error) throw error;
    } else {
      const { error } = await supabase.from('tenant_bill_occupancy_factors').insert(Object.assign({ tenant_id: tenantId }, row));
      if (error) throw error;
    }
  }
  if (toDelete.length) {
    const { error } = await supabase.from('tenant_bill_occupancy_factors').delete().in('id', toDelete).eq('tenant_id', tenantId);
    if (error) throw error;
  }
  const { data, error: reErr } = await supabase.from('tenant_bill_occupancy_factors')
    .select('id, factor, date_from, date_to').eq('tenant_id', tenantId).order('date_from', { ascending: true });
  if (reErr) throw reErr;
  const history = (data || []).map(periodFromRow);
  let current = null;
  history.forEach(function (h) { if (h.from <= today && (!h.to || h.to >= today)) current = h; });
  if (!current && history.length) current = history[history.length - 1];
  if (current && current.factor > 0) {
    const { error: updErr } = await supabase.from('tenants').update({ bill_occupancy_factor: current.factor }).eq('id', tenantId);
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
        ? r.factor_history.map(function (h) { return { id: null, from: h.from, to: h.to || null, factor: Number(h.factor) }; })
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
