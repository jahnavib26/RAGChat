import { supabase } from '../utils/supabaseClient';

export async function insertMessage({ session_id, role, content, created_at }) {
  const { data, error } = await supabase
    .from('messages')
    .insert({ session_id, role, content, created_at })
    .select('id')
    .single();
  if (error) throw error;
  return data;
}

export async function listMessages(session_id) {
  const { data, error } = await supabase
    .from('messages')
    .select('id, role, content, created_at')
    .eq('session_id', session_id)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}
