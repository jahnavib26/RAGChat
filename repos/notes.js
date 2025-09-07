// repos/notes.js
import { supabase } from '../utils/supabaseClient';

export async function insertNote({ text, source = 'manual' }) {
  const { data, error } = await supabase
    .from('notes')
    .insert({ text, source })      // user_id nullable in public mode
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function upsertTag(name) {
  const { data, error } = await supabase
    .from('tags')
    .upsert({ name })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function linkNoteTag(note_id, tag_id) {
  const { error } = await supabase.from('note_tags').insert({ note_id, tag_id });
  if (error && !String(error.message).includes('duplicate')) throw error;
}

export async function insertReminder({ note_id, title, due_at, timezone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
  const { data, error } = await supabase
    .from('reminders')
    .insert({ note_id, title, due_at, timezone })
    .select()
    .single();
  if (error) throw error;
  return data;
}
