import { useRef, useState } from "react";
import { Mic, Square } from "lucide-react";
import {
  isVoiceAskSupported,
  mergeTranscript,
  speechRecognitionConstructor,
  voiceErrorMessage,
  type SpeechRecognitionLike
} from "../lib/voice";
import { unreachableMessage } from "../lib/api";
import { Card, inputClass, primaryButtonClass } from "./ui";

const EXAMPLES = [
  "What is the score?",
  "Who is the top scorer?",
  "What happened in the last over?",
  "Who is leading the leaderboard?"
];

/**
 * Ask the Match (Phase 6): the LLM only classifies the question;
 * the answer is built deterministically from match data.
 */
export function AskPanel() {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // Phase 9D Voice Ask: mic only on tap, transcript stays editable,
  // user reviews and presses Ask — nothing auto-submits, no audio
  // is stored by this app.
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceSupported = isVoiceAskSupported();

  function toggleVoice() {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const Ctor = speechRecognitionConstructor();
    if (!Ctor) {
      setVoiceNote(
        "Voice input is not supported in this browser. You can type your question instead."
      );
      return;
    }
    const recognition = new Ctor();
    recognition.lang = "en-IN";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;
    let finalText = "";
    recognition.onresult = (event) => {
      let interim = "";
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result.isFinal) finalText += result[0].transcript;
        else interim += result[0].transcript;
      }
      setQuestion(mergeTranscript(finalText, interim));
    };
    recognition.onerror = (event) => {
      setVoiceNote(voiceErrorMessage(event.error));
      setListening(false);
    };
    recognition.onend = () => {
      setListening(false);
      recognitionRef.current = null;
    };
    recognitionRef.current = recognition;
    setVoiceNote("Listening… speak your question, then review it and press Ask.");
    setListening(true);
    try {
      recognition.start();
    } catch {
      setListening(false);
      setVoiceNote("Voice input could not start. You can type your question instead.");
    }
  }

  async function submitAsk(questionOverride?: string) {
    const text = (questionOverride ?? question).trim();
    if (!text || sending) return;
    if (questionOverride) setQuestion(questionOverride);
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/matches/demo/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: text })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) {
          throw new Error("Too many questions — please wait a minute and retry.");
        }
        if (res.status >= 500) {
          throw new Error("Could not reach the server. Please retry in a moment.");
        }
        throw new Error(data.error ?? "Question could not be answered");
      }
      setAnswer(data.answer as string);
    } catch (caught) {
      setError(unreachableMessage(caught, "Question could not be answered"));
    } finally {
      setSending(false);
    }
  }

  return (
    <Card title="Ask the Match" labelledBy="ask-heading">
      <p className="mt-3 text-muted">
        Ask about the score, target, top scorer, best bowler, last
        over, partnership, recent wickets or the leaderboard.
        Answers come from the match data, never from AI guessing.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            className="rounded-full border border-line bg-surface2 px-4 py-1.5 text-sm font-medium text-ivory/90 hover:border-emerald2"
            onClick={() => void submitAsk(example)}
          >
            {example}
          </button>
        ))}
      </div>
      <form
        className="mt-4 grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submitAsk();
        }}
      >
        <label className="grid gap-1 text-sm" htmlFor="ask-question">
          Your question
          <input
            id="ask-question"
            className={inputClass}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            maxLength={300}
            placeholder="e.g. How many runs are needed to win?"
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={sending || question.trim().length === 0}
            className={primaryButtonClass}
          >
            {sending ? "Thinking…" : "Ask"}
          </button>
          <button
            type="button"
            onClick={toggleVoice}
            aria-pressed={listening}
            aria-label={listening ? "Stop voice input" : "Ask by voice"}
            className="inline-flex items-center gap-2 rounded-xl border border-line bg-surface2 px-4 py-2.5 font-semibold text-ivory/90 hover:border-emerald2"
          >
            {listening ? (
              <Square size={16} aria-hidden="true" />
            ) : (
              <Mic size={16} aria-hidden="true" />
            )}
            {listening ? "Stop" : "Voice"}
          </button>
          <span className="text-sm text-muted">
            {question.length}/300 · no login needed
            {!voiceSupported &&
              " · voice input not supported in this browser"}
          </span>
        </div>
        {voiceNote && (
          <p className="text-sm text-muted" role="status">
            {voiceNote}
          </p>
        )}
        {error && (
          <p className="text-wicket" role="alert">
            {error}
          </p>
        )}
        {answer && !error && (
          <p className="mt-2 text-ivory/90" role="status">
            {answer}
          </p>
        )}
      </form>
    </Card>
  );
}
