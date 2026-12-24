import type { Metadata } from "next";
import { Geist_Mono } from "next/font/google";
import "./globals.css";

// The whole site uses one monospace font (see globals.css).
const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Fund my artifact",
  description: "Contribute any amount to fund one of three artifacts.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={geistMono.variable}>
      <body>{children}</body>
    </html>
  );
}
