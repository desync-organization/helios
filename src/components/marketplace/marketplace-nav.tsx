"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, Box, TerminalSquare } from "lucide-react";
import { cn } from "@/lib/utils";

const links = [
    { href: "/", label: "Models" },
    { href: "/developer", label: "Developers" },
    { href: "/security", label: "Security" },
];

export function MarketplaceNav() {
    const pathname = usePathname();

    return (
        <header className="market-nav">
            <Link href="/" className="market-brand" aria-label="Helios model marketplace home">
                <span className="market-brand-mark"><Box aria-hidden="true" /></span>
                <span>HELIOS / SLM</span>
            </Link>

            <nav className="market-nav-links" aria-label="Primary navigation">
                {links.map((link) => (
                    <Link
                        key={link.href}
                        href={link.href}
                        className={cn("market-nav-link", pathname === link.href && "is-active")}
                    >
                        {link.label}
                    </Link>
                ))}
            </nav>

            <div className="market-nav-actions">
                <span className="market-status"><i /> Vault online</span>
                <Link href="/account" className="market-account-button">
                    <TerminalSquare aria-hidden="true" /> Account <ArrowUpRight aria-hidden="true" />
                </Link>
            </div>
        </header>
    );
}
