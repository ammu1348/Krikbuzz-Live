import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import type { PublicUser } from "../../../shared/types";
import { storeSession, unreachableMessage } from "../lib/api";
import { navigate } from "../lib/router";
import { StadiumBackdrop, TeamCrest } from "../components/art";
import { ghostButtonClass, inputClass, primaryButtonClass } from "../components/ui";

function go(path: string) {
  return (event: React.MouseEvent) => {
    event.preventDefault();
    navigate(path);
  };
}

/**
 * Login / signup (mockup 4): split screen with stadium artwork
 * left and the form right. Same API flow as earlier phases;
 * signup always creates a fan account server-side.
 */
export function AuthPage({
  user,
  onSignedIn,
  onLogout
}: {
  user: PublicUser | null;
  onSignedIn: (user: PublicUser) => void;
  onLogout: () => void;
}) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submitAuth(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "signup" ? { name, email, password } : { email, password }
        )
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error ?? "Login failed");
      }
      storeSession(data.token as string, data.user as PublicUser);
      onSignedIn(data.user as PublicUser);
      setPassword("");
      navigate("/match/demo");
    } catch (caught) {
      setError(unreachableMessage(caught, "Something went wrong"));
    } finally {
      setSubmitting(false);
    }
  }

  // Capped, centred split container: at browser zoom-out the CSS
  // viewport grows, so an uncapped full-viewport panel would stay
  // screen-filling while the px-capped form shrank beside it.
  // Capping width + height makes image and form scale together.
  return (
    <div className="mx-auto grid w-full max-w-[1440px] lg:min-h-[min(calc(100dvh-57px),880px)] lg:grid-cols-[1.1fr_1fr]">
      {/* Left: stadium artwork */}
      <section
        aria-label="About the match"
        className="relative overflow-hidden text-white"
      >
        <StadiumBackdrop variant="portrait" positionClass="object-[50%_68%] lg:object-[38%_50%]" />
        <div
          className="absolute inset-0 bg-gradient-to-b from-[#0f172a]/85 via-[#0f172a]/40 to-[#0f172a]/20"
          aria-hidden="true"
        />
        <div className="relative flex h-full flex-col justify-center px-[clamp(1.25rem,4vw,3.5rem)] py-[clamp(2rem,6dvh,4rem)]">
          <h1 className="text-[clamp(2rem,4.5vw,3.75rem)] font-extrabold leading-[1.05] tracking-tight">
            Join the action
          </h1>
          <p className="mt-4 max-w-lg text-[clamp(1rem,1.4vw,1.125rem)] leading-relaxed text-white/92 sm:mt-5">
            Follow a live Simulated T20 match between Emerald City XI
            (EME) and Harbor Royals (HAR). Track ball-by-ball updates,
            stats, predictions, and the leaderboard.
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-x-6 gap-y-4 sm:mt-9 sm:gap-x-8">
            <div className="flex items-center gap-3.5">
              <TeamCrest code="EME" size={62} />
              <div>
                <p className="text-2xl font-extrabold">EME</p>
                <p className="text-white/85">Emerald City XI</p>
              </div>
            </div>
            <span className="font-bold text-white/80">VS</span>
            <div className="flex items-center gap-3.5">
              <TeamCrest code="HAR" size={62} />
              <div>
                <p className="text-2xl font-extrabold">HAR</p>
                <p className="text-white/85">Harbor Royals</p>
              </div>
            </div>
          </div>
          <p className="mt-7 text-sm text-white/70 sm:mt-9">
            Fictional teams and players · simulated ball by ball.
          </p>
        </div>
      </section>

      {/* Right: form / account */}
      <section
        aria-labelledby="auth-heading"
        className="flex items-center justify-center bg-pitch px-[clamp(1.25rem,4vw,3.5rem)] py-[clamp(2rem,6dvh,4rem)]"
      >
        <div className="w-full max-w-[clamp(400px,30vw,480px)]">
          {user ? (
            <>
              <h2 id="auth-heading" className="text-[clamp(1.75rem,3vw,2.25rem)] font-extrabold leading-tight tracking-tight">
                Your account
              </h2>
              <p className="mt-5 text-lg">
                Signed in as <strong>{user.name}</strong> ({user.role}).
              </p>
              <p className="mt-1 text-muted">{user.email}</p>
              <div className="mt-7 flex flex-wrap gap-3">
                <a href="/match/demo" onClick={go("/match/demo")} className={primaryButtonClass}>
                  Go to the live match
                </a>
                <button type="button" onClick={onLogout} className={ghostButtonClass}>
                  Log out
                </button>
              </div>
            </>
          ) : (
            <>
              <h2 id="auth-heading" className="text-[clamp(1.75rem,3vw,2.25rem)] font-extrabold leading-tight tracking-tight">
                {mode === "signup" ? "Create your account" : "Welcome back"}
              </h2>
              <form onSubmit={submitAuth} className="mt-8 grid gap-5">
                {mode === "signup" && (
                  <div className="grid gap-2">
                    <label htmlFor="auth-name" className="font-semibold">
                      Full name
                    </label>
                    <input
                      id="auth-name"
                      className={`${inputClass} min-h-[48px] text-base`}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      required
                      autoComplete="name"
                      placeholder="Enter your full name"
                    />
                  </div>
                )}
                <div className="grid gap-2">
                  <label htmlFor="auth-email" className="font-semibold">
                    Email
                  </label>
                  <input
                    id="auth-email"
                    className={`${inputClass} min-h-[48px] text-base`}
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                    autoComplete="email"
                    placeholder="Enter your email address"
                  />
                </div>
                <div className="grid gap-2">
                  <label htmlFor="auth-password" className="font-semibold">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="auth-password"
                      className={`${inputClass} min-h-[48px] pr-12 text-base`}
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                      minLength={8}
                      autoComplete={
                        mode === "signup" ? "new-password" : "current-password"
                      }
                      aria-describedby="auth-password-hint"
                      placeholder={
                        mode === "signup" ? "Create a password" : "Enter your password"
                      }
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((show) => !show)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      aria-pressed={showPassword}
                      className="absolute right-1 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full text-muted hover:text-ivory"
                    >
                      {showPassword ? (
                        <EyeOff size={20} aria-hidden="true" />
                      ) : (
                        <Eye size={20} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  <span id="auth-password-hint" className="text-sm text-muted">
                    At least 8 characters.
                  </span>
                </div>
                {error && (
                  <p className="font-medium text-wicket" role="alert">
                    {error}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className="min-h-[52px] w-full rounded-xl bg-emerald2 px-6 py-3.5 text-lg font-extrabold text-accentInk disabled:opacity-50"
                >
                  {submitting
                    ? "Please wait…"
                    : mode === "signup"
                      ? "Create account"
                      : "Log in"}
                </button>
              </form>

              <p className="mt-6 text-center text-muted">
                {mode === "signup" ? (
                  <>
                    Already have an account?{" "}
                    <button
                      type="button"
                      className="inline-flex min-h-[44px] items-center px-1 font-bold text-accentText underline underline-offset-4"
                      onClick={() => {
                        setMode("login");
                        setError(null);
                      }}
                    >
                      Log in
                    </button>
                  </>
                ) : (
                  <>
                    New here?{" "}
                    <button
                      type="button"
                      className="inline-flex min-h-[44px] items-center px-1 font-bold text-accentText underline underline-offset-4"
                      onClick={() => {
                        setMode("signup");
                        setError(null);
                      }}
                    >
                      Create account
                    </button>
                  </>
                )}
              </p>
              <p className="mt-5 text-center">
                <a
                  href="/match/demo"
                  onClick={go("/match/demo")}
                  className="inline-flex min-h-[44px] items-center px-1 font-bold text-accentText underline underline-offset-4"
                >
                  Continue as guest
                </a>
              </p>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
