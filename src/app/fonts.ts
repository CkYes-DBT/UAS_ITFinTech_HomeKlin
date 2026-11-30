import localFont from "next/font/local";

// The apps' two families (T3b; see the Token mapping in markdown/design.md), loaded once for the root
// layout. The redesign's fonts are in src/app/fonts-forest.ts, loaded only by the pages that opt in
// to `.theme-forest` (the landing page and the admin console). Both are variable fonts, so no weights
// are listed.
// Bricolage Grotesque also loads its optical-size axis: large headings get the display cut.
// Since the redesign (D5) every route group uses the forest fonts; only the 404 page still uses these
// two, so they are not preloaded (`preload: false`): preloading them put 140 KB at High priority ahead
// of the landing page's LCP image on every page (T36, docs/qa/webperf-2026-11-26.md, finding 1).
// Source: node_modules/next/dist/docs/01-app/03-api-reference/02-components/font.md
// ("Using a font definitions file")
// Offline build (contract 2026-11-30): the fonts are the same variable files (SIL OFL, licences next to
// them in src/app/fonts/), served from the app itself instead of Google Fonts; the latin subset only,
// which covers Indonesian and English.
const bricolage = localFont({
  src: "./fonts/bricolage-grotesque-latin-opsz.woff2",
  weight: "200 800",
  style: "normal",
  variable: "--font-bricolage",
  preload: false,
});

const figtree = localFont({
  src: "./fonts/figtree-latin-wght.woff2",
  weight: "300 900",
  style: "normal",
  variable: "--font-figtree",
  preload: false,
});

/** The CSS variables for both families, for the <html> element. */
export const appFontVariables = `${bricolage.variable} ${figtree.variable}`;
