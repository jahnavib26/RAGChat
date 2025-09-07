// utils/supabaseClient.js
import { createClient } from '@supabase/supabase-js';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import 'react-native-get-random-values';
import 'react-native-url-polyfill/auto';

/**
 * Read config from expo-extra first (app.json/app.config.js),
 * then fall back to EXPO_PUBLIC_* envs (good for EAS and local).
 */
const SUPABASE_URL =
  Constants.expoConfig?.extra?.SUPABASE_URL ||
  process.env.EXPO_PUBLIC_SUPABASE_URL;

const SUPABASE_ANON_KEY =
  Constants.expoConfig?.extra?.SUPABASE_ANON_KEY ||
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

/**
 * If you’re running in “public mode” (no auth), keep this true.
 * If you use Supabase Auth (magic links, etc.), set to false.
 *
 * Note: This flag is only used for a warning message here; your app logic
 * decides public vs auth behavior. We always create the client the same way.
 */
const PUBLIC_MODE =
  Constants.expoConfig?.extra?.PUBLIC_MODE ??
  (process.env.EXPO_PUBLIC_PUBLIC_MODE ?? 'true') === 'true';

// Minimal storage adapter for auth session persistence (works in Expo)
const ExpoSecureStoreAdapter = {
  getItem: (key) => SecureStore.getItemAsync(key),
  setItem: (key, value) => SecureStore.setItemAsync(key, value),
  removeItem: (key) => SecureStore.deleteItemAsync(key),
};

// Basic validation + helpful logs (redact anon key in logs)
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  const redacted = SUPABASE_ANON_KEY
    ? SUPABASE_ANON_KEY.slice(0, 6) + '…redacted'
    : '❌ MISSING';
  console.warn(
    [
      '⚠️ Supabase config missing.',
      `   SUPABASE_URL: ${SUPABASE_URL || '❌ MISSING'}`,
      `   SUPABASE_ANON_KEY: ${redacted}`,
      '',
      'Fix one of these:',
      ' • In app.json/app.config.js -> expo.extra: { "SUPABASE_URL": "...", "SUPABASE_ANON_KEY": "..." }',
      ' • Or set EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_ANON_KEY env vars.',
    ].join('\n')
  );
}

if (PUBLIC_MODE) {
  console.log('ℹ️ Supabase: running in PUBLIC_MODE (RLS must allow anonymous reads/writes).');
} else {
  console.log('ℹ️ Supabase: auth mode (sessions persisted with SecureStore).');
}

// Create the client
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  // Provide a fetch that works in React Native (global fetch is fine in Expo)
  global: { fetch },
  auth: {
    storage: ExpoSecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false, // RN does not use URL-based auth callbacks
  },
  // You can set default schema/options here if you use edge functions, etc.
  // db: { schema: 'public' },
});

// Optional tiny helper for quick pings during debugging
export async function pingSupabase() {
  try {
    const { data, error } = await supabase.from('sessions').select('id').limit(1);
    if (error) throw error;
    console.log('✅ Supabase reachable. Example query ok.');
    return true;
  } catch (e) {
    console.warn('❌ Supabase ping failed:', e?.message || e);
    return false;
  }
}
