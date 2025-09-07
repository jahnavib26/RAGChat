// supabaseAuth.js
import { supabase } from './supabaseClient.js';

export async function getUser() {
  const { data } = await supabase.auth.getUser();
  return data.user ?? null;
}

export function onAuthStateChange(cb) {
  return supabase.auth.onAuthStateChange((_e, session) => cb(session?.user ?? null));
}

export async function signInWithEmail(email) {
  return supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: 'ragchat://auth' } });
}

export async function signInWithPassword(email, password) {
  return supabase.auth.signInWithPassword({ email, password });
}

export async function signOut() {
  await supabase.auth.signOut();
}
