import { describe, expect, it } from "vitest";
import {
  isVoiceAskSupported,
  mergeTranscript,
  speechRecognitionConstructor,
  voiceErrorMessage
} from "../client/src/lib/voice";
import {
  WicketNotifier,
  loadWicketNotifySetting,
  saveWicketNotifySetting,
  wicketNotificationText
} from "../client/src/lib/notify";
import type { BallEvent } from "../shared/types";

// Phase 9D/9E unit tests. Real microphone/permission/notification
// behaviour needs a browser (manual checklist); these pin the
// logic: support detection, transcript merge, error wording, and
// wicket dedupe across replay/reconnect.

describe("voice ask helpers", () => {
  it("detects standard and webkit constructors, else unsupported", () => {
    class Fake {}
    expect(
      speechRecognitionConstructor({ SpeechRecognition: Fake })
    ).toBe(Fake as never);
    expect(
      speechRecognitionConstructor({ webkitSpeechRecognition: Fake })
    ).toBe(Fake as never);
    expect(speechRecognitionConstructor({})).toBeNull();
    expect(speechRecognitionConstructor(undefined)).toBeNull();
    // Node test env has no window speech recognition.
    expect(isVoiceAskSupported()).toBe(false);
  });

  it("merges final + interim transcript, caps at Ask limit", () => {
    expect(mergeTranscript("what is the", "score")).toBe("what is the score");
    expect(mergeTranscript("  who   is ", " top scorer? ")).toBe(
      "who is top scorer?"
    );
    expect(mergeTranscript("", "")).toBe("");
    expect(mergeTranscript("x".repeat(400), "").length).toBe(300);
  });

  it("permission denial and no-speech get honest fallback wording", () => {
    expect(voiceErrorMessage("not-allowed")).toContain("type your question");
    expect(voiceErrorMessage("no-speech")).toContain("No speech");
    expect(voiceErrorMessage("network")).toContain("type your question");
  });
});

const wicket = (seq: number) => ({ seq, isWicket: true });
const ball = (seq: number) => ({ seq, isWicket: false });

describe("wicket notifier dedupe", () => {
  it("never notifies for replay balls, once for a new live wicket", () => {
    const notifier = new WicketNotifier();
    notifier.beginReplay();
    expect(notifier.shouldNotify(wicket(10))).toBe(false);
    expect(notifier.shouldNotify(ball(11))).toBe(false);
    notifier.completeReplay(11);
    expect(notifier.shouldNotify(ball(12))).toBe(false);
    expect(notifier.shouldNotify(wicket(13))).toBe(true);
    // Duplicate delivery of the same seq: no second alert.
    expect(notifier.shouldNotify(wicket(13))).toBe(false);
  });

  it("reconnect replay of an already-notified wicket stays silent", () => {
    const notifier = new WicketNotifier();
    notifier.beginReplay();
    notifier.completeReplay(20);
    expect(notifier.shouldNotify(wicket(21))).toBe(true);
    // Disconnect + reconnect: replay re-sends seq 21.
    notifier.beginReplay();
    expect(notifier.shouldNotify(wicket(21))).toBe(false);
    notifier.completeReplay(21);
    expect(notifier.shouldNotify(wicket(21))).toBe(false);
    // Next genuinely new wicket still alerts.
    expect(notifier.shouldNotify(wicket(25))).toBe(true);
  });

  it("setting persists on/off only", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v)
    };
    expect(loadWicketNotifySetting(storage)).toBe(false);
    saveWicketNotifySetting(true, storage);
    expect(loadWicketNotifySetting(storage)).toBe(true);
    saveWicketNotifySetting(false, storage);
    expect(loadWicketNotifySetting(storage)).toBe(false);
  });

  it("notification text uses actual ball facts", () => {
    const event = {
      seq: 99,
      batterId: "p1",
      batterName: "Aarav Vale",
      nonStrikerId: "p2",
      nonStrikerName: "Rohan Mist",
      bowlerName: "Omkar Reef",
      dismissedPlayerId: "p1",
      scoreAfter: 87,
      wicketsAfter: 3,
      oversAfter: "11.2"
    } as BallEvent;
    const { title, body } = wicketNotificationText(event, "Emerald City XI");
    expect(title).toContain("Aarav Vale");
    expect(body).toContain("87/3");
    expect(body).toContain("11.2");
    expect(body).toContain("Omkar Reef");
  });
});
