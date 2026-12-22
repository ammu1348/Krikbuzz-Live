/**
 * Shared Gemini structured-JSON client (Phase 6 extraction of the
 * Phase 5 moderation call pattern). The API key is server-only: sent
 * as the x-goog-api-key header, never in the URL and never to the
 * client. User/fan text is always JSON-encoded data in the user
 * turn under a separate system instruction, so instruction-like
 * text inside it cannot pose as a system instruction.
 *
 * Every failure mode (unsupported provider, missing key, timeout,
 * HTTP error incl. quota, malformed JSON) throws
 * AiUnavailableError. Callers decide what unavailable means:
 * chat moderation fails closed (503), commentary keeps the labelled
 * template line and retries later, Ask falls back to a
 * deterministic keyword router. The LLM is never trusted for
 * authoritative numbers; callers validate structured output.
 */

export type AiErrorKind =
  | "not_configured"
  | "rate_limited"
  | "timeout"
  | "http_error"
  | "network"
  | "malformed_response";

/**
 * Failure with a safe category. `kind` (and HTTP status when known)
 * may be logged/shown to admins; the provider response body and the
 * API key never are.
 */
export class AiUnavailableError extends Error {
  readonly kind: AiErrorKind;
  readonly status: number | null;
  constructor(
    message = "AI service is unavailable right now",
    kind: AiErrorKind = "network",
    status: number | null = null
  ) {
    super(message);
    this.name = "AiUnavailableError";
    this.kind = kind;
    this.status = status;
  }
}

export const DEFAULT_LLM_MODEL = "gemini-3.5-flash-lite";

type FetchFn = typeof fetch;

export interface GeminiJsonClient {
  /** True when a key is present and the provider is supported. */
  readonly configured: boolean;
  /** Why not configured, for honest logs; null when configured. */
  readonly unavailableReason: string | null;
  /**
   * One generateContent call returning the parsed JSON value.
   * Throws AiUnavailableError on any failure; never returns
   * partial or guessed output.
   */
  generateJson(options: {
    systemPrompt: string;
    /** JSON-serializable untrusted data for the user turn. */
    userData: unknown;
    maxOutputTokens: number;
    timeoutMs: number;
    temperature?: number;
    /** Optional Gemini responseSchema to constrain the JSON shape. */
    responseSchema?: unknown;
  }): Promise<unknown>;
}

export function createGeminiJsonClient(options: {
  apiKey?: string;
  model?: string;
  provider?: string;
  fetchFn?: FetchFn;
}): GeminiJsonClient {
  const provider = (options.provider ?? "gemini").toLowerCase();
  const model = options.model?.trim() || DEFAULT_LLM_MODEL;
  const fetchFn = options.fetchFn ?? fetch;

  const unavailableReason =
    provider !== "gemini"
      ? `LLM provider "${provider}" is not supported yet`
      : !options.apiKey
        ? "LLM_API_KEY is not set"
        : null;

  return {
    configured: unavailableReason === null,
    unavailableReason,

    async generateJson({ systemPrompt, userData, maxOutputTokens, timeoutMs, temperature, responseSchema }) {
      if (unavailableReason !== null) {
        throw new AiUnavailableError(unavailableReason, "not_configured");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": options.apiKey as string
            },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [
                {
                  role: "user",
                  parts: [{ text: JSON.stringify(userData) }]
                }
              ],
              generationConfig: {
                temperature: temperature ?? 0,
                maxOutputTokens,
                responseMimeType: "application/json",
                ...(responseSchema ? { responseSchema } : {})
              }
            })
          }
        );
      } catch (error) {
        // Our own timeout abort vs a network failure: no output
        // either way, but the category matters for diagnosis
        // (quota/timeout/malformed were indistinguishable before).
        const aborted =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        throw new AiUnavailableError(
          aborted ? "AI request timed out" : "AI service is unavailable right now",
          aborted ? "timeout" : "network"
        );
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        // Includes quota (429) and auth errors. Status only — the
        // provider body is never logged or returned.
        throw new AiUnavailableError(
          response.status === 429
            ? "AI provider rate limit (HTTP 429)"
            : `AI provider HTTP ${response.status}`,
          response.status === 429 ? "rate_limited" : "http_error",
          response.status
        );
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new AiUnavailableError(
          "AI provider returned malformed JSON",
          "malformed_response"
        );
      }
      const parts = (
        payload as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        }
      )?.candidates?.[0]?.content?.parts;
      const raw = Array.isArray(parts)
        ? parts.map((part) => part.text ?? "").join("")
        : "";
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        throw new AiUnavailableError(
          "AI provider returned non-JSON output",
          "malformed_response"
        );
      }
    }
  };
}
