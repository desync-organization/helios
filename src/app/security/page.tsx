import { Archive, Binary, EyeOff, KeyRound, ScanSearch, ShieldCheck } from "lucide-react";

const controls = [
    { icon: Archive, title: "Private object storage", text: "Ciphertext-only, immutable paths, signed GET URLs, and no public bucket mode." },
    { icon: KeyRound, title: "Envelope encryption", text: "A unique AES-256-GCM key per artifact, wrapped to the broker and re-wrapped per desktop device." },
    { icon: Binary, title: "Safe formats first", text: "GGUF, SafeTensors, and ONNX are accepted. Pickle-backed formats are rejected at intake." },
    { icon: ScanSearch, title: "Deterministic scanning", text: "YARA, antivirus, secrets, structure, license, resource, and behavioral checks run before review." },
    { icon: ShieldCheck, title: "Signed release", text: "Only a reviewer-approved manifest can transition a quarantine object into the published registry." },
    { icon: EyeOff, title: "No plaintext cache", text: "The desktop vault stores encrypted chunks; decrypted bytes are confined to the trusted inference path." },
];

export default function SecurityPage() {
    return (
        <main className="subpage">
            <section className="subpage-hero">
                <div><p className="eyebrow">SECURITY MODEL / DEFENSE IN DEPTH</p><h1>Sensitive weights need more than a hidden URL.</h1></div>
                <p>Helios separates artifact confidentiality, purchase entitlement, device identity, model review, and release signing so a failure in one control does not silently publish a model.</p>
            </section>
            <section className="security-controls">
                {controls.map((control, index) => {
                    const Icon = control.icon;
                    return <article key={control.title}><span>{String(index + 1).padStart(2, "0")}</span><Icon /><h2>{control.title}</h2><p>{control.text}</p></article>;
                })}
            </section>
            <section className="security-boundary">
                <p className="eyebrow">TRUST BOUNDARY / IMPORTANT</p>
                <h2>Encryption can protect storage and delivery. It cannot make usable client-side weights impossible to extract from a fully compromised device.</h2>
                <p>Helios minimizes exposure with device keys, OS-protected key material, ciphertext-at-rest, renderer isolation, revocation, and short grants. High-value publishers should additionally require attestation or a confidential inference service.</p>
            </section>
        </main>
    );
}
