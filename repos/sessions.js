// repos/sessions.js
import { supabase } from '../utils/supabaseClient';

/**
 * Upsert a session (insert or update).
 * @param {Object} params
 * @param {string} [params.id] - Session ID if updating existing.
 * @param {string} params.title - Session title.
 * @returns {Promise<Object>} - The inserted/updated session row.
 */
export async function upsertSession({ id, title }) {
  try {
    // If id exists, update; else insert
    const payload = id ? { id, title } : { title };

    const { data, error } = await supabase
      .from('sessions')
      .upsert(payload, { onConflict: 'id' }) // ensures update if exists
      .select()
      .single();

    if (error) throw error;
    return data;
  } catch (e) {
    console.error('❌ upsertSession failed:', e?.message || e);
    throw e;
  }
}

/**
 * Get a list of all sessions, sorted by updated_at descending.
 * @returns {Promise<Array>} - Array of session rows.
 */
export async function listSessions() {
  try {
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .order('updated_at', { ascending: false }); // NEWEST FIRST

    if (error) throw error;
    return data || [];
  } catch (e) {
    console.error('❌ listSessions failed:', e?.message || e);
    return [];
  }
}

/**
 * Delete a session by id.
 * @param {string} id - Session ID.
 * @returns {Promise<boolean>} - True if successful.
 */
export async function deleteSession(id) {
  try {
    const { error } = await supabase
      .from('sessions')
      .delete()
      .eq('id', id);

    if (error) throw error;
    return true;
  } catch (e) {
    console.error(`❌ deleteSession(${id}) failed:`, e?.message || e);
    return false;
  }
}

/**
 * Rename a session.
 * @param {string} id - Session ID.
 * @param {string} title - New title.
 * @returns {Promise<Object>} - Updated session row.
 */
export async function renameSession(id, title) {
  try {
    const { data, error } = await supabase
      .from('sessions')
      .update({ title })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    return data;
  } catch (e) {
    console.error(`❌ renameSession(${id}) failed:`, e?.message || e);
    throw e;
  }
}
