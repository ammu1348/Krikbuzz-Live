/**
 * Phase 9D Voice Ask helpers.
 *
 * Browser SpeechRecognition only: no paid service, no audio is
 * recorded, uploaded, or stored by this app — recognition happens
 * in the browser/OS speech service, and only the resulting text
 * lands in the (editable) question box. The user reviews/edits the
 * transcript and presses Ask themselves; nothing auto-submits.
 * The microphone is requested only when the user taps the button.
 */

export interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  onresult:
    | ((event: {
        results: ArrayLike<
          ArrayLike<{ transcript: string }> & { isFinal: boolean }
        >;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

type RecognitionConstructor = new () => SpeechRecognitionLike;

export function speechRecognitionConstructor(
  win: Record<string, unknown> | undefined =
    typeof window === "undefined"
      ? undefined
      : (window as unknown as Record<string, unknown>)
): RecognitionConstructor | null {
  if (!win) return null;
  const ctor =
    (win.SpeechRecognition as RecognitionConstructor | undefined) ??
    (win.webkitSpeechRecognition as RecognitionConstructor | undefined);
  return typeof ctor === "function" ? ctor : null;
}

export function isVoiceAskSupported(): boolean {
  return speechRecognitionConstructor() !== null;
}

/**
 * Join final + interim transcripts into the text shown in the box.
 * Pure and unit-tested; trims and caps length to the Ask limit.
 */
export function mergeTranscript(
  finalText: string,
  interimText: string,
  maxLength = 300
): string {
  const joined = `${finalText} ${interimText}`.replace(/\s+/g, " ").trim();
  return joined.slice(0, maxLength);
}

/** Friendly, honest message per recognition error. */
export function voiceErrorMessage(error: string): string {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone permission was denied. You can type your question instead.";
    case "no-speech":
      return "No speech was heard. Tap the mic and try again, or type your question.";
    case "audio-capture":
      return "No microphone was found. You can type your question instead.";
    case "network":
      return "Speech recognition needs a network connection in this browser. You can type your question instead.";
    default:
      return "Voice input stopped. You can type your question instead.";
  }
}
