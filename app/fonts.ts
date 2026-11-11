import { Geist_Mono, Inter, JetBrains_Mono } from "next/font/google";

/**
 * Every font the app loads, defined once: each call of a font loader is one
 * hosted copy of that font. The real pages use Inter and JetBrains Mono
 * (app/(site)/bench.css reads `--font-inter` and `--font-jetbrains`), the dev
 * pages Inter and Geist Mono (app/dev/dev.css).
 */
export const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  display: "swap",
});

export const jetBrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin"],
  weight: ["400", "500"],
});

export const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});
