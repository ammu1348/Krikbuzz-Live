/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}", "./client/index.html", "./client/src/**/*.{ts,tsx}"],
  darkMode: ["class", '[data-theme="dark"]'],
  theme: {
    extend: {
      colors: {
        // Theme-variable colours (see index.css): one toggle
        // re-skins every component that uses these names.
        pitch: "var(--bg)",
        surface: "var(--surface)",
        surface2: "var(--surface-2)",
        ivory: "var(--text)",
        muted: "var(--muted)",
        line: "var(--border)",
        emerald2: "var(--accent)",
        accentText: "var(--accent-text)",
        accentInk: "var(--accent-ink)",
        forest: "var(--forest)",
        wicket: "var(--wicket)",
        trophy: "var(--trophy)",
        input: "var(--input)"
      }
    }
  },
  plugins: []
};
