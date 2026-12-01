// Where profile sync stores its (encrypted) data: a Supabase project set up
// with server/sync.sql. Both values are public by design; the project's
// secret ("service role") key must never be put here.
//
// While either is empty, the Sync section in Settings says sync is not set up
// and the app works exactly as before.
export const SYNC_SERVER = {
  url: 'https://unjltaqjtknmnhkikgpo.supabase.co', // https://<project>.supabase.co
  key: 'sb_publishable_IcSlPJ2BW3Bz1b0K14zk-g_X4eON1bC', // the project's publishable (or legacy anon) key
};
