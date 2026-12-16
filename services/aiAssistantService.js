// services/aiAssistantService.js
// Client side of the admin-only AI Assistant. Conversations/messages are read straight from
// Supabase (RLS: only the owning active super_admin/administrator sees them); questions go to the
// `ai-assistant` Edge Function, which holds the Gemini key and the read-only data tools.
import { supabase } from '../lib/supabaseClient.js';
import { describeFunctionError } from '../lib/errors.js?v=2';

export async function listConversations(profileId) {
  var q = supabase.from('ai_conversations').select('id, title, updated_at').order('updated_at', { ascending: false }).limit(100);
  if (profileId) q = q.eq('owner_profile_id', profileId);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map(function (r) { return { id: r.id, title: r.title || 'Conversación', updatedAt: r.updated_at }; });
}

export async function getMessages(conversationId) {
  const { data, error } = await supabase.from('ai_messages')
    .select('id, role, content, tools_used, created_at')
    .eq('conversation_id', conversationId).order('created_at', { ascending: true }).limit(500);
  if (error) throw error;
  return (data || []).map(function (r) {
    return { id: r.id, role: r.role, content: r.content, toolsUsed: r.tools_used || [], createdAt: r.created_at };
  });
}

/** Resolves { conversationId, reply, toolsUsed, tokensUsed }; throws an Error with a user-safe message. */
export async function sendMessage(conversationId, message) {
  const body = { message: message };
  if (conversationId) body.conversationId = conversationId;
  const res = await supabase.functions.invoke('ai-assistant', { body: body });
  if (res.error) throw await describeFunctionError(res.error, 'El asistente no está disponible, inténtalo de nuevo');
  if (res.data && res.data.error) throw new Error(res.data.error);
  return res.data;
}
