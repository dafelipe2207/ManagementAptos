import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Checks the proof of payment (photo/PDF) a tenant attached to a rent report or a bill-share report
// against what they reported (amount, date). Writes proof_check_status / proof_check_note /
// proof_checked_at on every report of the submission and notifies the tenant and the staff when the
// proof is missing or does not match. A read failure is never an error for the client: it is stored
// as 'unreadable' (staff are told to check by hand).
//
// Secrets: GEMINI_API_KEY (same reader as analyze-bill). SUPABASE_* are provided by the platform.
// Body: { kind: 'rent' | 'bill', reportIds: string[] }  ->  { status, note }

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
const GEMINI_MODEL = "gemini-3.6-flash";
const GEMINI_TIMEOUT_MS = 25000;
const NOTIFICATION_CATEGORY = "payment_report";
const MIME_OK = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
}

function money(n: number): string { return "$" + n.toFixed(2); }

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
interface Extracted { isPaymentProof: boolean; amount: number | null; date: string | null; reference: string | null; receiverName: string | null }
interface Result { status: string; note: string }

function geminiPrompt(): string {
  return `You are reading a proof of payment: a bank transfer receipt, banking-app screenshot or similar.
Return ONLY a JSON object with exactly these keys:
{
  "isPaymentProof": true if the image/PDF is a bank/transfer receipt or payment confirmation, false otherwise,
  "amount": the amount actually paid in the transfer, as a plain number (no "$", no thousands separators), or null if not visible,
  "date": the payment date as "YYYY-MM-DD" (dates are day-first, e.g. 05/09/2026 = 5 September 2026), or null,
  "reference": the payment reference/description typed by the payer, or null,
  "receiverName": the name of the account that received the money, or null
}
Do not guess: use null for anything you cannot read.`;
}

async function readProof(base64: string, mimeType: string): Promise<Extracted> {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not configured");
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: geminiPrompt() }, { inlineData: { mimeType, data: base64 } }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json" }
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error("Gemini error " + res.status);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Gemini returned no data");
  let p: Row;
  try { p = JSON.parse(text); } catch (_e) {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (!m) throw new Error("unreadable answer");
    p = JSON.parse(m[0]);
  }
  const amt = typeof p.amount === "number" ? p.amount : parseFloat(String(p.amount ?? "").replace(/[^0-9.\-]/g, ""));
  return {
    isPaymentProof: p.isPaymentProof === true,
    amount: isFinite(amt) ? amt : null,
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(p.date || "")) ? String(p.date) : null,
    reference: p.reference ? String(p.reference) : null,
    receiverName: p.receiverName ? String(p.receiverName) : null
  };
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function mimeFor(path: string, blobType: string): string {
  if (MIME_OK.includes(blobType)) return blobType;
  const ext = (path.split(".").pop() || "").toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (ext === "pdf") return "application/pdf";
  return blobType || "";
}

function daysApart(a: string, b: string): number {
  return Math.abs((Date.parse(a.slice(0, 10) + "T00:00:00Z") - Date.parse(b.slice(0, 10) + "T00:00:00Z")) / 86400000);
}

function compare(ex: Extracted, reportedAmount: number, paymentDate: string | null): Result {
  if (!ex.isPaymentProof || ex.amount == null) return { status: "unreadable", note: "No se pudo leer el comprobante, revisa manualmente" };
  if (Math.abs(ex.amount - reportedAmount) > 0.01) {
    return {
      status: "amount_mismatch",
      note: ex.amount < reportedAmount
        ? `El comprobante muestra ${money(ex.amount)}, pero se reportó ${money(reportedAmount)}: falta comprobante por el total`
        : `El comprobante muestra ${money(ex.amount)}, no coincide con ${money(reportedAmount)} reportado`
    };
  }
  if (ex.date && paymentDate && daysApart(ex.date, paymentDate) > 3) {
    return { status: "date_mismatch", note: `La fecha del comprobante (${ex.date}) no coincide con la fecha reportada (${paymentDate.slice(0, 10)})` };
  }
  return { status: "ok", note: "Comprobante coincide" };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);

  const callerToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!callerToken) return json({ error: "Missing Authorization header." }, 401);
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const callerClient = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${callerToken}` } }
  });
  const { data: callerData, error: callerErr } = await callerClient.auth.getUser();
  if (callerErr || !callerData?.user) return json({ error: "Not signed in." }, 401);
  const callerUid = callerData.user.id;

  let body: { kind?: string; reportIds?: string[] };
  try { body = await req.json(); } catch (_e) { return json({ error: "Invalid request body." }, 400); }
  const kind = body.kind;
  const reportIds = Array.isArray(body.reportIds) ? body.reportIds.filter((x) => typeof x === "string" && x) : [];
  if ((kind !== "rent" && kind !== "bill") || !reportIds.length) return json({ error: "Missing kind or reportIds." }, 400);
  const table = kind === "rent" ? "rent_payment_reports" : "payment_reports";

  const { data: reports, error: repErr } = await admin.from(table).select("*").in("id", reportIds);
  if (repErr || !reports || reports.length !== reportIds.length) return json({ error: "Reports not found." }, 404);

  // Caller must be an active staff member, or the tenant who made every one of these reports.
  const { data: callerProfile } = await admin.from("profiles").select("role, is_active").eq("auth_user_id", callerUid).maybeSingle();
  const isStaff = !!callerProfile && callerProfile.is_active && (callerProfile.role === "super_admin" || callerProfile.role === "administrator");
  const tenantId: string = reports[0].tenant_id;
  if (!isStaff) {
    const { data: tenantRow } = await admin.from("tenants").select("id").eq("auth_user_id", callerUid).maybeSingle();
    if (!tenantRow || reports.some((r: Row) => r.tenant_id !== tenantRow.id)) return json({ error: "Not allowed." }, 403);
  }
  if (reports.some((r: Row) => r.tenant_id !== tenantId)) return json({ error: "Reports belong to different tenants." }, 403);
  if (reports.some((r: Row) => r.status !== "pending")) return json({ error: "Only pending reports can be checked." }, 409);

  const first = reports[0];
  const proofPath: string = first.proof_path || "";
  const paymentDate: string | null = first.payment_date || null;

  // Property + reported amount.
  let propertyId: string | null = first.property_id || null;
  let reportedAmount: number;
  if (kind === "rent") {
    reportedAmount = Number(first.amount) || 0;
  } else {
    const { data: bill } = await admin.from("bills").select("property_id").eq("id", first.bill_id).maybeSingle();
    propertyId = bill?.property_id || null;
    if (first.amount != null) reportedAmount = Number(first.amount);
    else {
      const { data: allocs } = await admin.from("bill_allocations").select("amount").in("id", reports.map((r: Row) => r.allocation_id));
      reportedAmount = (allocs || []).reduce((s: number, a: Row) => s + (Number(a.amount) || 0), 0);
    }
  }

  let result: Result;
  if (!proofPath) {
    result = { status: "missing_proof", note: "No se adjuntó comprobante" };
  } else {
    try {
      const { data: blob, error: dlErr } = await admin.storage.from("receipts").download(proofPath);
      if (dlErr || !blob) throw new Error("download failed");
      const mime = mimeFor(proofPath, blob.type);
      if (!MIME_OK.includes(mime)) {
        result = { status: "unreadable", note: "El archivo adjunto no es una imagen ni un PDF, revisa manualmente" };
      } else {
        const ex = await readProof(toBase64(new Uint8Array(await blob.arrayBuffer())), mime);
        result = compare(ex, reportedAmount, paymentDate);
        if (ex.reference && first.reference && ex.reference.trim().toLowerCase() !== String(first.reference).trim().toLowerCase()) {
          result.note += ". Referencia en el comprobante: " + ex.reference;
        }
      }
    } catch (e) {
      console.error("verify-payment-proof: read failed:", (e as Error).message);
      result = { status: "unreadable", note: "No se pudo leer el comprobante, revisa manualmente" };
    }
  }

  const { error: updErr } = await admin.from(table).update({
    proof_check_status: result.status, proof_check_note: result.note, proof_checked_at: new Date().toISOString()
  }).in("id", reportIds);
  if (updErr) console.error("verify-payment-proof: update failed:", updErr.message);

  if (result.status !== "ok") {
    try { await notify(admin, kind, reportIds[0], tenantId, propertyId, reportedAmount, result); }
    catch (e) { console.error("verify-payment-proof: notify failed:", (e as Error).message); }
  }
  return json(result);
});

async function notify(admin: ReturnType<typeof createClient>, kind: string, firstId: string, tenantId: string,
  propertyId: string | null, amount: number, result: Result) {
  const [{ data: tenant }, { data: prop }] = await Promise.all([
    admin.from("tenants").select("auth_user_id, full_name").eq("id", tenantId).maybeSingle(),
    propertyId ? admin.from("properties").select("name").eq("id", propertyId).maybeSingle() : Promise.resolve({ data: null })
  ]);
  const propName = prop?.name || "la propiedad";
  const title = result.status === "missing_proof" ? "Falta el comprobante de pago"
    : result.status === "amount_mismatch" ? (/falta comprobante/.test(result.note) ? "Falta comprobante por el total" : "Comprobante no coincide")
    : result.status === "date_mismatch" ? "Comprobante no coincide"
    : "No se pudo leer el comprobante";
  const body = `${propName}: pago reportado de ${money(amount)}. ${result.note}.`.replace(/\.\.$/, ".");
  const relatedTable = kind === "rent" ? "rent_payment_reports" : "payment_reports";
  const dedupKey = `proof-check:${kind}:${firstId}:${result.status}`;

  const rows: Row[] = [];
  const base = { title, body, category: NOTIFICATION_CATEGORY, related_table: relatedTable, related_id: firstId, property_id: propertyId, tenant_id: tenantId, dedup_key: dedupKey };
  if (result.status !== "unreadable" && tenant?.auth_user_id) rows.push({ ...base, auth_user_id: tenant.auth_user_id });
  const staffBody = `${tenant?.full_name || "Un inquilino"} · ${body}`;
  let staffQuery = admin.from("profiles").select("id, auth_user_id, role").eq("is_active", true).not("auth_user_id", "is", null);
  staffQuery = staffQuery.in("role", ["super_admin", "administrator"]);
  const { data: staff } = await staffQuery;
  let adminIds = new Set<string>();
  if (propertyId) {
    const { data: pas } = await admin.from("property_administrators").select("profile_id").eq("property_id", propertyId);
    adminIds = new Set((pas || []).map((x: Row) => x.profile_id));
  }
  for (const p of (staff || []) as Row[]) {
    if (p.role === "super_admin" || adminIds.has(p.id)) rows.push({ ...base, body: staffBody, auth_user_id: p.auth_user_id });
  }
  if (rows.length) {
    const { error } = await admin.from("notifications").upsert(rows, { onConflict: "auth_user_id,dedup_key", ignoreDuplicates: true });
    if (error) throw error;
  }
}
