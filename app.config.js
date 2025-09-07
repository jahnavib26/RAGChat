// app.config.js
export default ({ config }) => ({
  ...config,

    plugins: [
    ...(config.plugins || []),
    "expo-notifications",
  ],
  
  extra: {
    ...config.extra,
    SUPABASE_URL: process.env.EXPO_PUBLIC_SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
  },
});
