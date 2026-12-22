import type { ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import type { ConnectionStatus } from "../hooks/useLiveMatch";

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  disconnected: "Disconnected"
};

/** Connection pill. role=status announces changes, not every ball. */
export function StatusPill({ status }: { status: ConnectionStatus }) {
  const live = status === "live";
  return (
    <span
      role="status"
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm font-semibold ${
        live
          ? "border-emerald2 text-accentText"
          : "border-trophy text-trophy"
      }`}
    >
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full ${
          live ? "live-dot bg-emerald2" : "bg-trophy"
        }`}
      />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Card({
  title,
  children,
  labelledBy,
  className = ""
}: {
  title?: string;
  children: ReactNode;
  labelledBy?: string;
  className?: string;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={`rounded-2xl border border-line bg-surface p-5 shadow-sm sm:p-6 ${className}`}
    >
      {title && (
        <h2 id={labelledBy} className="text-xl font-bold tracking-tight">
          {title}
        </h2>
      )}
      {children}
    </section>
  );
}

export function SkeletonCard({ label }: { label: string }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-6" aria-busy="true">
      <span className="sr-only">{label}</span>
      <div className="skeleton h-4 w-32" aria-hidden="true" />
      <div className="skeleton mt-4 h-10 w-64 max-w-full" aria-hidden="true" />
      <div className="skeleton mt-3 h-4 w-48 max-w-full" aria-hidden="true" />
      <div className="skeleton mt-2 h-4 w-40 max-w-full" aria-hidden="true" />
    </div>
  );
}

export function ErrorCard({
  message,
  onRetry
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="rounded-2xl border border-wicket bg-surface p-6">
      <p className="flex items-center gap-2 font-semibold text-wicket">
        <AlertTriangle size={18} aria-hidden="true" /> Something went wrong
      </p>
      <p className="mt-2 text-muted">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-4 inline-flex items-center gap-2 rounded-xl bg-emerald2 px-5 py-2.5 font-bold text-accentInk"
      >
        <RotateCcw size={16} aria-hidden="true" /> Retry
      </button>
    </div>
  );
}

export const inputClass =
  "w-full rounded-xl border border-line bg-input px-4 py-3 text-ivory placeholder:text-muted";
export const primaryButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-emerald2 px-6 py-3 font-bold text-accentInk disabled:opacity-50";
export const ghostButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-line px-5 py-2.5 font-semibold text-ivory";
