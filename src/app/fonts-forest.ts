import localFont from "next/font/local";

// The redesign's three families (markdown/design.md, Typography), for the pages that opt in to
// `.theme-forest`: the landing page (src/app/[locale]/(marketing)/layout.tsx) and the admin console
// (src/app/[locale]/(admin)/layout.tsx). Declared once here so both share one instance of each font;
// kept apart from src/app/fonts.ts (imported by the root layout) so the other apps do not download
// them until they migrate. Inter and Inter Tight are variable fonts; Instrument Serif is used only in
// italic, at its one weight.
// Source: node_modules/next/dist/docs/01-app/03-api-reference/02-components/font.md
// ("Using a font definitions file")
// Offline build: local woff2 files (SIL OFL, licences in src/app/fonts/), latin subset.
const interTight = localFont({
  src: "./fonts/inter-tight-latin-wght.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--font-inter-tight",
});
const inter = localFont({
  src: "./fonts/inter-latin-wght.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--font-inter",
});
const instrumentSerif = localFont({
  src: "./fonts/instrument-serif-latin-400-italic.woff2",
  weight: "400",
  style: "italic",
  variable: "--font-instrument-serif",
});

/** The CSS variables for the three families, for the element that carries `theme-forest`. */
export const forestFontVariables = `${interTight.variable} ${inter.variable} ${instrumentSerif.variable}`;
