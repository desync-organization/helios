"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
    ArrowRight,
    Check,
    ChevronRight,
    Cpu,
    Download,
    HardDrive,
    KeyRound,
    MemoryStick,
    Search,
    ShieldCheck,
    X,
} from "lucide-react";
import {
    formatModelPrice,
    marketplaceModels,
    type MarketplaceModel,
} from "@/lib/marketplace/catalog";

const capabilityFilters = ["All", "Code", "Frontend", "Triage", "Embedding"];

function matchesCapability(model: MarketplaceModel, filter: string): boolean {
    if (filter === "All") return true;
    const haystack = `${model.name} ${model.capabilities.join(" ")}`.toLowerCase();
    const needle = filter === "Embedding" ? "embedding" : filter.toLowerCase();
    return haystack.includes(needle) || (filter === "Code" && haystack.includes("patch"));
}

function ModelDetail({ model, onClose }: { model: MarketplaceModel; onClose: () => void }) {
    const [checkoutState, setCheckoutState] = useState<"idle" | "loading" | "entitled">("idle");
    const [checkoutError, setCheckoutError] = useState<string | null>(null);
    const [installState, setInstallState] = useState<"idle" | "installing" | "installed">("idle");
    const [installMessage, setInstallMessage] = useState<string | null>(null);
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const isDesktop = useSyncExternalStore(
        () => () => undefined,
        () => window.heliosDesktop?.isDesktop === true,
        () => false,
    );

    useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        document.body.style.overflow = "hidden";
        closeButtonRef.current?.focus();
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === "Escape") onClose();
        };
        window.addEventListener("keydown", closeOnEscape);
        return () => {
            document.body.style.overflow = previousOverflow;
            window.removeEventListener("keydown", closeOnEscape);
            previousFocus?.focus();
        };
    }, [onClose]);

    useEffect(() => {
        if (!isDesktop || !window.heliosDesktop) return;
        return window.heliosDesktop.onModelStatus((status) => {
            if (status.slug !== model.slug) return;
            setInstallMessage(`${status.message} · ${status.progress}%`);
            if (status.state === "installed") setInstallState("installed");
        });
    }, [isDesktop, model.slug]);

    async function startCheckout() {
        setCheckoutState("loading");
        setCheckoutError(null);
        const response = await fetch("/api/marketplace/checkout", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ modelSlug: model.slug }),
        });
        const result = await response.json() as { url?: string; entitled?: boolean; error?: string };
        if (response.status === 401) {
            window.location.assign("/account");
            return;
        }
        if (!response.ok) {
            setCheckoutState("idle");
            setCheckoutError(result.error ?? "Checkout could not be started.");
            return;
        }
        if (result.url) {
            window.location.assign(result.url);
            return;
        }
        setCheckoutState("entitled");
    }

    async function installInDesktop() {
        if (!window.heliosDesktop) return;
        setInstallState("installing");
        setInstallMessage("Requesting a device-bound grant…");
        try {
            await window.heliosDesktop.installModel(model.slug);
            setInstallState("installed");
            setInstallMessage("Encrypted model installed in the local vault.");
        } catch (error) {
            setInstallState("idle");
            setInstallMessage(error instanceof Error ? error.message : "The encrypted model could not be installed.");
        }
    }

    return (
        <motion.aside
            className="model-detail"
            role="dialog"
            aria-modal="true"
            aria-labelledby="model-detail-title"
            initial={{ x: 36, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 36, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        >
            <button ref={closeButtonRef} className="detail-close" onClick={onClose} aria-label="Close model details">
                <X />
            </button>
            <p className="eyebrow">{model.publisher} / {model.version}</p>
            <h2 id="model-detail-title">{model.name}</h2>
            <p className="detail-summary">{model.summary}</p>

            <div className="detail-price-row">
                <strong>{formatModelPrice(model.priceCents)}</strong>
                <span>{model.priceCents === 0 ? "community license" : "one-time developer license"}</span>
            </div>

            <dl className="detail-specs">
                <div><dt>Base</dt><dd>{model.baseModel}</dd></div>
                <div><dt>Format</dt><dd>{model.format} / {model.quantization}</dd></div>
                <div><dt>Context</dt><dd>{model.contextWindow}</dd></div>
                <div><dt>License</dt><dd>{model.license}</dd></div>
            </dl>

            <div className="detail-capabilities">
                <p>Capabilities</p>
                {model.capabilities.map((capability) => (
                    <span key={capability}><Check /> {capability}</span>
                ))}
            </div>

            <button className="detail-cta" type="button" onClick={startCheckout} disabled={checkoutState !== "idle"}>
                {checkoutState === "loading" ? "Opening secure checkout…" : checkoutState === "entitled" ? "Entitlement active" : model.priceCents === 0 ? "Add to account" : "Purchase encrypted access"} <ArrowRight />
            </button>
            {checkoutError && <p className="form-message is-error">{checkoutError}</p>}
            {isDesktop && (
                <button className="detail-cta detail-cta-secondary" type="button" onClick={installInDesktop} disabled={installState !== "idle"}>
                    <Download /> {installState === "installing" ? "Streaming ciphertext…" : installState === "installed" ? "Installed in secure vault" : "Install encrypted model"}
                </button>
            )}
            {installMessage && <p className="desktop-install-status">{installMessage}</p>}
            <p className="detail-footnote">
                Listing metadata is live. Artifact delivery activates only after quarantine review and a signed release.
            </p>
        </motion.aside>
    );
}

export function MarketplaceShell() {
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState("All");
    const [selected, setSelected] = useState<MarketplaceModel | null>(null);

    const visibleModels = useMemo(() => {
        const normalizedQuery = query.trim().toLowerCase();
        return marketplaceModels.filter((model) => {
            const searchable = `${model.name} ${model.baseModel} ${model.publisher} ${model.capabilities.join(" ")}`.toLowerCase();
            return searchable.includes(normalizedQuery) && matchesCapability(model, filter);
        });
    }, [filter, query]);

    return (
        <main className="marketplace-page">
            <section className="market-hero">
                <motion.div
                    initial={{ opacity: 0, y: 18 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
                    className="market-hero-copy"
                >
                    <p className="eyebrow">LOCAL MODELS / VERIFIED RELEASES</p>
                    <h1>Small models.<br /><span>Serious work.</span></h1>
                    <p className="market-hero-description">
                        Purpose-built SLMs delivered as encrypted artifacts to the Helios desktop runtime.
                    </p>
                </motion.div>

                <motion.div
                    className="vault-visual"
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ delay: 0.12, duration: 0.7 }}
                >
                    <div className="vault-orbit vault-orbit-one" />
                    <div className="vault-orbit vault-orbit-two" />
                    <div className="vault-core"><KeyRound /><span>AES-256-GCM</span></div>
                    <div className="vault-label vault-label-top">DEVICE-BOUND KEY</div>
                    <div className="vault-label vault-label-bottom">PLAINTEXT NEVER CACHED</div>
                </motion.div>
            </section>

            <section className="catalog-section">
                <div className="catalog-heading">
                    <div>
                        <p className="eyebrow">MODEL REGISTRY / {marketplaceModels.length} LISTINGS</p>
                        <h2>Deploy locally</h2>
                    </div>
                    <div className="catalog-proof"><ShieldCheck /> Signed manifests · private objects · revocable grants</div>
                </div>

                <div className="catalog-toolbar">
                    <label className="market-search">
                        <Search aria-hidden="true" />
                        <span className="sr-only">Search models</span>
                        <input
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            placeholder="Search models, publishers, capabilities"
                        />
                        <kbd>⌘ K</kbd>
                    </label>
                    <div className="filter-row" aria-label="Capability filters">
                        {capabilityFilters.map((item) => (
                            <button key={item} onClick={() => setFilter(item)} className={filter === item ? "is-active" : ""}>
                                {item}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="model-table" role="table" aria-label="Available small language models">
                    <div className="model-row model-header" role="row">
                        <span>Model</span><span>Capability</span><span>Storage</span><span>RAM</span><span>License</span><span />
                    </div>
                    {visibleModels.map((model, index) => (
                        <motion.button
                            key={model.slug}
                            className="model-row"
                            onClick={() => setSelected(model)}
                            initial={{ opacity: 0, y: 12 }}
                            whileInView={{ opacity: 1, y: 0 }}
                            viewport={{ once: true, amount: 0.4 }}
                            transition={{ delay: index * 0.035 }}
                        >
                            <span className="model-identity">
                                <i>{String(index + 1).padStart(2, "0")}</i>
                                <span><strong>{model.name}</strong><small>{model.baseModel} · {model.quantization}</small></span>
                            </span>
                            <span className="model-capability">{model.capabilities[0]}</span>
                            <span className="model-metric"><HardDrive /> {model.storageGb} GB</span>
                            <span className="model-metric"><MemoryStick /> {model.ramGb} GB</span>
                            <span className="model-license">{formatModelPrice(model.priceCents)}</span>
                            <span className="model-open">Details <ChevronRight /></span>
                        </motion.button>
                    ))}
                    {visibleModels.length === 0 && <p className="empty-models">No models match this filter.</p>}
                </div>
            </section>

            <section className="delivery-strip">
                <div><span>01</span><Cpu /><strong>Entitle</strong><p>Purchase or approve access with RBAC.</p></div>
                <div><span>02</span><KeyRound /><strong>Bind</strong><p>Wrap the content key to one desktop device.</p></div>
                <div><span>03</span><ShieldCheck /><strong>Stream</strong><p>Download ciphertext; decrypt only for inference.</p></div>
            </section>

            <AnimatePresence>
                {selected && <ModelDetail model={selected} onClose={() => setSelected(null)} />}
            </AnimatePresence>
            <AnimatePresence>
                {selected && <motion.button aria-label="Close model details" className="detail-scrim" onClick={() => setSelected(null)} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />}
            </AnimatePresence>
        </main>
    );
}
