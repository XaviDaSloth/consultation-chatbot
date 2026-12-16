import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// Supabase Auth is used only to give each browser a real, verifiable identity
// (anonymous sign-in, no login screen). All data access goes through the API.

let client: SupabaseClient | null = null;
let pendingToken: Promise<string> | null = null;

function getClient(): SupabaseClient {
  if (client) return client;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set.",
    );
  }

  client = createClient(url, anonKey);
  return client;
}

async function loadToken(): Promise<string> {
  const supabase = getClient();

  // getSession() refreshes an expired access token automatically.
  const { data } = await supabase.auth.getSession();
  if (data.session) return data.session.access_token;

  const { data: created, error } = await supabase.auth.signInAnonymously();
  if (error || !created.session) {
    if (error?.code === "anonymous_provider_disabled") {
      throw new Error(
        "Sign-in is turned off for this app. Enable anonymous sign-ins in Supabase (Authentication, Sign In / Providers).",
      );
    }
    throw new Error("Could not start a session. Please refresh and try again.");
  }
  return created.session.access_token;
}

/**
 * Returns a valid access token, signing in anonymously on first use.
 * Concurrent callers share one request so the page can't create two users.
 */
export function getAccessToken(): Promise<string> {
  if (!pendingToken) {
    pendingToken = loadToken().finally(() => {
      pendingToken = null;
    });
  }
  return pendingToken;
}

/** Forget the current identity (used if the server rejects the token). */
export async function resetAuth(): Promise<void> {
  try {
    await getClient().auth.signOut();
  } catch {
    // Nothing useful to do; the next request will sign in again.
  }
}
