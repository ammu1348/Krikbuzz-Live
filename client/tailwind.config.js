/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}", "./client/index.html", "./client/src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        pitch: "#0B1210",
        surface: "#17231D",
        emerald2: "#1FA971",
        ivory: "#F7F8F5",
        wicket: "#D64545",
        trophy: "#D4B36B"
      }
    }
  },
  plugins: []
};
