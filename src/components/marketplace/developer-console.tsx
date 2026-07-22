"use client";

import { useState, type FormEvent } from "react";
import { upload } from "@vercel/blob/client";
import {
    BadgeCheck,
    CircleDollarSign,
    FileLock2,
    FlaskConical,
    ScanSearch,
    ShieldCheck,
    UploadCloud,
} from "lucide-react";
import { prepareEncryptedModel } from "@/lib/marketplace/encrypted-model";

const reviewStages = [
    { icon: FileLock2, title: "Quarantine", detail: "Private object, immutable digest, no publish path" },
    { icon: ScanSearch, title: "Static analysis", detail: "Format parser, YARA, secrets, unsafe opcodes, SBOM" },
    { icon: FlaskConical, title: "Behavior sandbox", detail: "Network-denied inference, prompt and resource probes" },
    { icon: BadgeCheck, title: "Human release", detail: "License evidence, eval report, signed manifest" },
];

type Progress = { phase: string; percent: number };

export function DeveloperConsole() {
    const [progress, setProgress] = useState<Progress | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [isError, setIsError] = useState(false);

    async function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setMessage(null);
        setIsError(false);
        const form = new FormData(event.currentTarget);
        const file = form.get("modelFile");
        if (!(file instanceof File) || file.size === 0) return;

        try {
            setProgress({ phase: "Requesting broker key", percent: 2 });
            const brokerResponse = await fetch("/api/marketplace/crypto/broker-key", { cache: "no-store" });
            const broker = await brokerResponse.json() as { publicKey?: JsonWebKey; error?: string };
            if (!brokerResponse.ok || !broker.publicKey) throw new Error(broker.error ?? "The model key broker is not configured.");

            const metadata = {
                name: String(form.get("name") ?? ""),
                baseModel: String(form.get("baseModel") ?? ""),
                version: String(form.get("version") ?? ""),
                format: String(form.get("format") ?? ""),
                license: String(form.get("license") ?? ""),
                rightsConfirmed: form.get("rightsConfirmed") === "on",
                storageGb: Number(form.get("storageGb")),
                ramGb: Number(form.get("ramGb")),
                priceCents: Math.round(Number(form.get("priceUsd")) * 100),
            };
            const encrypted = await prepareEncryptedModel(file, metadata, broker.publicKey, (percent) => {
                setProgress({ phase: "Encrypting locally", percent: Math.max(3, Math.round(percent * 0.55)) });
            });

            setProgress({ phase: "Uploading ciphertext", percent: 56 });
            const blob = await upload(`quarantine/${encrypted.archiveName}`, encrypted.stream, {
                access: "private",
                multipart: true,
                handleUploadUrl: "/api/marketplace/developer/uploads",
                clientPayload: encrypted.clientPayload,
                onUploadProgress: ({ percentage }) => {
                    setProgress({ phase: "Uploading ciphertext", percent: 56 + Math.round(percentage * 0.44) });
                },
            });

            setProgress({ phase: "Quarantined", percent: 100 });
            setMessage(`Submission received as ${blob.pathname}. Review starts only after the immutable object callback is verified.`);
            event.currentTarget.reset();
        } catch (error) {
            setProgress(null);
            setIsError(true);
            setMessage(error instanceof Error ? error.message : "Upload failed.");
        }
    }

    return (
        <>
            <section className="subpage-hero">
                <div>
                    <p className="eyebrow">DEVELOPER CONSOLE / ZERO-TRUST INTAKE</p>
                    <h1>Ship a specialist.<br />Keep the artifact private.</h1>
                </div>
                <p>
                    Source model bytes are encrypted in this browser before multipart upload. Every release remains quarantined until deterministic scans and a human reviewer pass it.
                </p>
            </section>

            <div className="panel-grid">
                <section className="surface-panel">
                    <h2>New model submission</h2>
                    <p>Developer RBAC and an approved payout account are required before a release can be sold.</p>
                    <form className="developer-form" onSubmit={handleSubmit}>
                        <div className="field-row">
                            <label>Display name<input name="name" required minLength={3} maxLength={80} placeholder="e.g. Legal Clause Scout" /></label>
                            <label>Version<input name="version" required pattern="^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$" placeholder="1.0.0" /></label>
                        </div>
                        <div className="field-row">
                            <label>Base model<input name="baseModel" required maxLength={160} placeholder="organization/model@revision" /></label>
                            <label>Safe format<select name="format" required defaultValue="gguf"><option value="gguf">GGUF</option><option value="safetensors">SafeTensors</option><option value="onnx">ONNX</option></select></label>
                        </div>
                        <div className="field-row field-row-three">
                            <label>Storage (GB)<input name="storageGb" type="number" min="0.01" max="5000" step="0.01" required /></label>
                            <label>RAM (GB)<input name="ramGb" type="number" min="0.25" max="1024" step="0.25" required /></label>
                            <label>Price (USD)<input name="priceUsd" type="number" min="0" max="10000" step="1" required /></label>
                        </div>
                        <label>License and rights basis<textarea name="license" required minLength={12} maxLength={1200} placeholder="License SPDX identifier, upstream terms, dataset provenance, and distribution rights." /></label>
                        <label className="file-drop">
                            <UploadCloud />
                            <span><strong>Choose source artifact</strong><small>.gguf, .safetensors, or .onnx · encrypted before upload</small></span>
                            <input name="modelFile" type="file" accept=".gguf,.safetensors,.onnx" required />
                        </label>
                        <label className="check-field"><input name="rightsConfirmed" type="checkbox" required /> I own or am authorized to distribute this artifact and its training-derived weights.</label>

                        {progress && (
                            <div className="upload-progress" aria-live="polite">
                                <div><span>{progress.phase}</span><strong>{progress.percent}%</strong></div>
                                <i><b style={{ width: `${progress.percent}%` }} /></i>
                            </div>
                        )}
                        {message && <p className={isError ? "form-message is-error" : "form-message"}>{message}</p>}
                        <button className="primary-action" type="submit" disabled={Boolean(progress && progress.percent < 100)}>
                            Encrypt &amp; submit <ShieldCheck />
                        </button>
                    </form>
                </section>

                <aside className="surface-panel review-panel">
                    <h2>Release gate</h2>
                    <p>Publishing is a state transition, not an upload side effect.</p>
                    <div className="review-stages">
                        {reviewStages.map((stage, index) => {
                            const Icon = stage.icon;
                            return (
                                <div key={stage.title}>
                                    <span>{String(index + 1).padStart(2, "0")}</span><Icon />
                                    <strong>{stage.title}</strong><p>{stage.detail}</p>
                                </div>
                            );
                        })}
                    </div>
                    <a href="/api/marketplace/developer/connect" className="connect-action"><CircleDollarSign /> Set up creator payouts</a>
                </aside>
            </div>
        </>
    );
}
