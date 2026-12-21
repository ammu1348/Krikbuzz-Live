import { useEffect, useState } from "react";

export default function App() {
  const [health, setHealth] = useState("checking");

  useEffect(() => {
    fetch("/api/health")
      .then((res) => res.json())
      .then((data) => setHealth(data.status === "ok" ? "API connected" : "API error"))
      .catch(() => setHealth("API not reachable"));
  }, []);

  return (
    <main className="min-h-screen bg-pitch text-ivory">
      <section className="mx-auto max-w-3xl px-6 py-16">
        <p className="text-sm font-semibold uppercase tracking-widest text-emerald2">
          Simulated T20 Match
        </p>
        <h1 className="mt-3 text-5xl font-bold">Krikbuzz Live</h1>
        <p className="mt-4 text-lg text-ivory/80">
          Emerald City XI vs Harbor Royals. Fictional teams and players.
          Live simulator arrives in Phase 2.
        </p>
        <p className="mt-8 inline-block rounded-full border border-emerald2 px-4 py-2 text-sm">
          {health}
        </p>
      </section>
    </main>
  );
}
