import type { PublicUser } from "../../../shared/types";

/** Session storage helpers — same keys the earlier phases used. */
export function getToken(): string | null {
  return window.localStorage.getItem("krikbuzz_token");
}

export function getStoredUser(): PublicUser | null {
  try {
    const saved = window.localStorage.getItem("krikbuzz_user");
    return saved ? (JSON.parse(saved) as PublicUser) : null;
  } catch {
    return null;
  }
}

export function storeSession(token: string, user: PublicUser): void {
  window.localStorage.setItem("krikbuzz_token", token);
  window.localStorage.setItem("krikbuzz_user", JSON.stringify(user));
}

export function clearSession(): void {
  window.localStorage.removeItem("krikbuzz_token");
  window.localStorage.removeItem("krikbuzz_user");
}

export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Honest message for a thrown fetch (server down / network lost). */
export function unreachableMessage(error: unknown, fallback: string): string {
  return error instanceof TypeError
    ? "Could not reach the server. Please retry in a moment."
    : error instanceof Error
      ? error.message
      : fallback;
}
