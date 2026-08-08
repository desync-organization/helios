"use client";

import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, LogOut, ShieldCheck, UserRound } from "lucide-react";

type Account = { id: string; email: string; displayName: string; role: string };

export function AccountConsole() {
    const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-up");
    const [account, setAccount] = useState<Account | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        void fetch("/api/marketplace/me", { cache: "no-store", signal: controller.signal })
            .then(async (response) => response.ok ? response.json() as Promise<{ user: Account }> : null)
            .then((result) => setAccount(result?.user ?? null))
            .catch((error: unknown) => {
                if (!(error instanceof DOMException && error.name === "AbortError")) setAccount(null);
            });
        return () => controller.abort();
    }, []);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setBusy(true);
        setMessage(null);
        const values = Object.fromEntries(new FormData(event.currentTarget).entries());
        const response = await fetch(`/api/marketplace/auth/${mode}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(values),
        });
        const result = await response.json() as { user?: Account; error?: string };
        setBusy(false);
        if (!response.ok || !result.user) {
            setMessage(result.error ?? "Authentication failed.");
            return;
        }
        setAccount(result.user);
    }

    async function signOut() {
        await fetch("/api/marketplace/auth/sign-out", { method: "POST" });
        setAccount(null);
    }

    return (
        <>
            <section className="subpage-hero account-hero">
                <div>
                    <p className="eyebrow">IDENTITY / ENTITLEMENTS / DEVICES</p>
                    <h1>One account.<br />Device-bound access.</h1>
                </div>
                <p>Sessions are HTTP-only and role checks are repeated in every sensitive route. Desktop grants are separate, short-lived, and bound to a registered public key.</p>
            </section>

            <div className="account-layout">
                <section className="surface-panel auth-panel">
                    {account ? (
                        <div className="signed-in-panel">
                            <span className="account-avatar"><UserRound /></span>
                            <p className="eyebrow">SIGNED IN</p>
                            <h2>{account.displayName}</h2>
                            <p>{account.email}</p>
                            <dl><div><dt>Role</dt><dd>{account.role}</dd></div><div><dt>User ID</dt><dd>{account.id}</dd></div></dl>
                            <button className="secondary-action" onClick={signOut}><LogOut /> Sign out</button>
                        </div>
                    ) : (
                        <>
                            <div className="auth-tabs">
                                <button onClick={() => setMode("sign-up")} className={mode === "sign-up" ? "is-active" : ""}>Create account</button>
                                <button onClick={() => setMode("sign-in")} className={mode === "sign-in" ? "is-active" : ""}>Sign in</button>
                            </div>
                            <form className="developer-form" onSubmit={submit}>
                                {mode === "sign-up" && <label>Display name<input name="displayName" minLength={2} maxLength={80} required /></label>}
                                <label>Email<input name="email" type="email" autoComplete="email" required /></label>
                                <label>Password<input name="password" type="password" minLength={12} autoComplete={mode === "sign-up" ? "new-password" : "current-password"} required /></label>
                                {mode === "sign-up" && <label>Developer invite (optional)<input name="developerInvite" type="password" autoComplete="off" /></label>}
                                {message && <p className="form-message is-error">{message}</p>}
                                <button className="primary-action" disabled={busy}>{busy ? "Verifying…" : mode === "sign-up" ? "Create secure account" : "Continue"}<KeyRound /></button>
                            </form>
                        </>
                    )}
                </section>

                <aside className="account-trust">
                    <div><ShieldCheck /><strong>RBAC at the data boundary</strong><p>Buyer, developer, reviewer, and admin roles are checked server-side.</p></div>
                    <div><KeyRound /><strong>No model key in the browser</strong><p>Only the Electron main process receives a key envelope for its device.</p></div>
                </aside>
            </div>
        </>
    );
}
