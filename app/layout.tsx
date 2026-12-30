import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Predict",
  description: "Paper-only prediction-market scout. Research, not advice.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

const NAV = [
  ["/", "Home"],
  ["/markets", "Markets"],
  ["/calls", "Calls"],
  ["/scoreboard", "Scoreboard"],
  ["/odds", "AI odds"],
  ["/spreads", "Spreads"],
  ["/accounts", "Accounts"],
  ["/settings", "Settings"],
] as const;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <div className="wrap">
            <Link href="/" className="brand">
              Predict
            </Link>
            <nav>
              {NAV.map(([href, label]) => (
                <Link key={href} href={href}>
                  {label}
                </Link>
              ))}
            </nav>
          </div>
        </header>
        <main className="wrap">
          <div className="banner">Paper only. Research, not advice. All times are Eastern Time.</div>
          {children}
        </main>
      </body>
    </html>
  );
}
