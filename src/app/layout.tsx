import type { Metadata } from "next";
import localFont from "next/font/local";
import { MarketplaceNav } from "@/components/marketplace/marketplace-nav";
import "./globals.css";

const caskaydiaCove = localFont({
  src: "../../public/fonts/CaskaydiaCoveNerdFont-Regular.ttf",
  variable: "--font-caskaydia-cove",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Helios SLM Marketplace",
  description: "Verified small language models, encrypted for local Helios runtimes.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={caskaydiaCove.variable}>
      <body className="font-sans antialiased">
        <MarketplaceNav />
        {children}
      </body>
    </html>
  );
}
