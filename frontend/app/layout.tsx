import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
export const metadata: Metadata = { title: "Fusion", description: "Explore and create community markets." };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {["archivo-latin", "jetbrains-mono-latin"].map((name) => (
          <link
            key={name}
            rel="preload"
            as="font"
            type="font/woff2"
            crossOrigin="anonymous"
            href={`/fonts/${name}.woff2`}
          />
        ))}
      </head>
      <body>{children}</body>
    </html>
  );
}
