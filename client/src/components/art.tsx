import type { BallEvent } from "../../../shared/types";

/**
 * Phase 7 v3 artwork: realistic AI-generated stadium photographs
 * (local files, see StadiumBackdrop) plus original SVG logo and
 * team shields drawn in code. Nothing is copied from the mockup
 * images — no photo regions, no traced crests.
 */

/** Three stumps with bails — the Krikbuzz logo mark. */
export function StumpsLogo({ size = 30 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      <g fill="#10b981">
        <rect x="5" y="7" width="4" height="19" rx="1.6" />
        <rect x="14" y="7" width="4" height="19" rx="1.6" />
        <rect x="23" y="7" width="4" height="19" rx="1.6" />
        <rect x="5.6" y="3.4" width="7.4" height="2.6" rx="1.3" />
        <rect x="19" y="3.4" width="7.4" height="2.6" rx="1.3" />
      </g>
      <path
        d="M3 29.5c4.5-1.6 21.5-1.6 26 0"
        stroke="#10b981"
        strokeWidth="1.6"
        fill="none"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Original team shields: EME = green city skyline + ball,
 * HAR = navy/gold lighthouse, waves and crown.
 */
export function TeamCrest({
  code,
  size = 72
}: {
  code: string;
  size?: number;
}) {
  const isEme = code === "EME";
  return (
    <svg
      width={size}
      height={size * 1.12}
      viewBox="0 0 80 90"
      role="img"
      aria-label={`${code} crest`}
      className="shrink-0 drop-shadow"
    >
      <path
        d="M40 3 74 12v34c0 22-15 34-34 41C21 80 6 68 6 46V12Z"
        fill={isEme ? "#0c2b21" : "#0d2242"}
        stroke={isEme ? "#10b981" : "#e8b93e"}
        strokeWidth="3"
      />
      {isEme ? (
        <g>
          {/* skyline */}
          <g fill="#10b981">
            <rect x="18" y="30" width="7" height="24" />
            <rect x="27" y="20" width="8" height="34" />
            <rect x="37" y="26" width="7" height="28" />
            <rect x="46" y="16" width="8" height="38" />
            <rect x="56" y="32" width="6" height="22" />
          </g>
          <g fill="#0c2b21">
            <rect x="29.5" y="25" width="3" height="4" />
            <rect x="48.5" y="22" width="3" height="4" />
            <rect x="39.5" y="32" width="3" height="4" />
          </g>
          {/* swoosh + ball */}
          <path
            d="M14 58c14-7 34-8 52-2-14 4-34 5-52 2Z"
            fill="#34d399"
            opacity="0.85"
          />
          <circle cx="58" cy="52" r="6" fill="#f8fafc" />
          <path
            d="M54 48c3 2 5 5 6 9M62 48c-3 2-5 5-6 9"
            stroke="#c93a2e"
            strokeWidth="1.2"
            fill="none"
          />
        </g>
      ) : (
        <g>
          {/* crown */}
          <path
            d="M30 22l4-8 6 6 6-6 4 8-2 5H32Z"
            fill="#e8b93e"
          />
          {/* lighthouse */}
          <path d="M36 58l2.4-24h3.2L44 58Z" fill="#f8fafc" />
          <rect x="37" y="30" width="6" height="5" fill="#e8b93e" />
          <path d="M37.4 44h5.2l.5 5h-6.2Z" fill="#1d4e79" />
          {/* waves */}
          <path
            d="M14 60c6-5 12-5 18 0s12 5 18 0 12-5 16-1v6c-4-4-10-4-16 1s-12 5-18 0-12-5-18 0Z"
            fill="#2e86c9"
          />
          <path
            d="M16 68c6-4 11-4 17 0s11 4 17 0 10-4 14-1"
            stroke="#7fc4ea"
            strokeWidth="2.4"
            fill="none"
            strokeLinecap="round"
          />
        </g>
      )}
      <text
        x="40"
        y="82"
        textAnchor="middle"
        fontSize="13"
        fontWeight="800"
        fill="#f8fafc"
        fontFamily="inherit"
      >
        {code}
      </text>
    </svg>
  );
}

/**
 * Realistic stadium photograph backdrop (AI-generated artwork,
 * stored locally in client/public/images — see README). Fills its
 * (relative, overflow-hidden) parent; callers add a dark gradient
 * overlay above it so text stays legible in both themes. The
 * image is decorative (alt="") and absolutely positioned, so it
 * never causes layout shift.
 */
export function StadiumBackdrop({
  variant = "wide",
  eager = false,
  positionClass = "object-center"
}: {
  variant?: "wide" | "portrait";
  eager?: boolean;
  positionClass?: string;
}) {
  return (
    <img
      src={
        variant === "portrait"
          ? "/images/stadium-portrait.webp"
          : "/images/stadium-wide.webp"
      }
      alt=""
      aria-hidden="true"
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      className={`absolute inset-0 h-full w-full object-cover ${positionClass}`}
    />
  );
}

/** Label for a delivery chip: W, Wd, Nb or the runs scored. */
export function ballChipLabel(ball: BallEvent): string {
  if (ball.isWicket) return "W";
  if (ball.extrasType === "wide") return "Wd";
  if (ball.extrasType === "no_ball") return "Nb";
  return String(ball.totalRuns);
}

/**
 * Coloured delivery chip, mockup colours: 4 green, 6 gold
 * (commentary list) or green (last-6 row), W salmon, else grey.
 */
export function BallChip({
  ball,
  shape = "rounded",
  sixGold = false
}: {
  ball: BallEvent;
  shape?: "rounded" | "circle";
  sixGold?: boolean;
}) {
  const label = ballChipLabel(ball);
  let classes = "bg-[#334155] text-[#e2e8f0]";
  if (ball.isWicket) classes = "bg-[#ff8a7a] text-[#4a0f08]";
  else if (ball.totalRuns === 6 && sixGold)
    classes = "bg-[#f2c94c] text-[#4a3403]";
  else if (ball.totalRuns >= 4) classes = "bg-[#10b981] text-[#04231a]";
  return (
    <span
      className={`inline-flex h-8 min-w-8 items-center justify-center px-1.5 text-sm font-extrabold ${
        shape === "circle" ? "rounded-full" : "rounded-lg"
      } ${classes}`}
      aria-label={`Delivery: ${label}`}
    >
      {label}
    </span>
  );
}

/** "Last 6 deliveries" chip row from real recent balls. */
export function LastSix({ balls }: { balls: BallEvent[] }) {
  const last = balls.slice(-6);
  if (last.length === 0) {
    return <span className="text-sm text-muted">Waiting for deliveries…</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {last.map((ball) => (
        <BallChip key={ball.seq} ball={ball} />
      ))}
    </span>
  );
}

const AVATAR_PASTELS = [
  "bg-[#7ee8c0] text-[#06392a]",
  "bg-[#bcd6f7] text-[#173a5e]",
  "bg-[#f7c8bc] text-[#5e2417]",
  "bg-[#f7e3a1] text-[#5e4a08]",
  "bg-[#c4ecec] text-[#0d4a4a]",
  "bg-[#e3c8f7] text-[#3d175e]"
];

/** Pastel initial avatar; colour is a stable hash of the name. */
export function InitialAvatar({
  name,
  size = 40
}: {
  name: string;
  size?: number;
}) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const pastel = AVATAR_PASTELS[hash % AVATAR_PASTELS.length];
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-extrabold ${pastel}`}
      style={{ width: size, height: size, fontSize: size * 0.38 }}
    >
      {initials || "?"}
    </span>
  );
}
