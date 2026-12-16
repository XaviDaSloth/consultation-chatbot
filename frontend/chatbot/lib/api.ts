import { getAccessToken, resetAuth } from "@/lib/supabase";

const DEFAULT_API_PORT = "8000";

export function getApiUrl(path = "") {
  const configuredUrl = process.env.NEXT_PUBLIC_API_URL?.trim();

  if (typeof window === "undefined") {
    const serverUrl = normalizeApiUrl(
      configuredUrl ?? `http://127.0.0.1:${DEFAULT_API_PORT}`,
    );
    return `${serverUrl}${path}`;
  }

  const fallbackUrl = `http://${window.location.hostname}:${DEFAULT_API_PORT}`;

  if (!configuredUrl) {
    return `${fallbackUrl}${path}`;
  }

  try {
    const url = new URL(normalizeApiUrl(configuredUrl));
    const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";

    if (isLoopback && window.location.hostname !== "localhost") {
      url.hostname = window.location.hostname;
    }

    return `${url.origin}${path}`;
  } catch {
    return `${fallbackUrl}${path}`;
  }
}

function normalizeApiUrl(url: string) {
  const withProtocol = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  return withProtocol.replace(/\/$/, "");
}

/** fetch() against the API with the user's bearer token attached. */
export async function apiFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  async function send() {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await getAccessToken()}`);
    return fetch(getApiUrl(path), { ...init, headers });
  }

  const res = await send();
  if (res.status !== 401) return res;

  // Token rejected (e.g. the user was deleted): start a fresh identity once.
  await resetAuth();
  return send();
}

/** Pulls a human-readable message out of an error response. */
export async function errorMessage(res: Response, fallback: string) {
  try {
    const body = await res.json();
    if (typeof body?.detail === "string") return body.detail;
  } catch {
    // Not JSON; use the fallback.
  }
  if (res.status === 413) return "That file is too large.";
  if (res.status === 429) return "Too many requests. Please wait a moment and try again.";
  if (res.status >= 500) return "The server had a problem. Please try again in a moment.";
  return fallback;
}
