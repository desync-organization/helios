const safeFormats = new Set(["gguf", "safetensors", "onnx"]);
const blockedText = /(?:ignore previous|system prompt|curl\s|wget\s|powershell|bash\s+-c|<script|javascript:|pickle|__reduce__)/i;

export type ModelUploadPayload = {
    archiveId: string;
    contentKeyEnvelope: string;
    metadata: {
        name: string;
        baseModel: string;
        version: string;
        format: string;
        license: string;
        rightsConfirmed: boolean;
        storageGb: number;
        ramGb: number;
        priceCents: number;
    };
};

export function validateModelUploadPayload(value: unknown): ModelUploadPayload {
    if (!value || typeof value !== "object") throw new Error("Missing upload metadata.");
    const payload = value as Partial<ModelUploadPayload>;
    const metadata = payload.metadata;
    if (!payload.archiveId || !/^[0-9a-f-]{36}$/i.test(payload.archiveId)) throw new Error("Invalid archive identifier.");
    if (!payload.contentKeyEnvelope || payload.contentKeyEnvelope.length < 300 || payload.contentKeyEnvelope.length > 1200) throw new Error("Invalid content-key envelope.");
    if (!metadata || typeof metadata !== "object") throw new Error("Missing model metadata.");
    if (!safeFormats.has(String(metadata.format).toLowerCase())) throw new Error("Executable or pickle-backed model formats are not accepted.");
    if (!metadata.rightsConfirmed || String(metadata.license).trim().length < 12) throw new Error("Distribution rights and license evidence are required.");
    if (!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(String(metadata.version))) throw new Error("A semantic version is required.");
    const combinedText = `${metadata.name} ${metadata.baseModel} ${metadata.license}`;
    if (blockedText.test(combinedText)) throw new Error("Potentially executable or adversarial metadata was rejected.");
    if (!Number.isFinite(metadata.storageGb) || metadata.storageGb <= 0 || metadata.storageGb > 5000) throw new Error("Storage requirement is outside the accepted range.");
    if (!Number.isFinite(metadata.ramGb) || metadata.ramGb < 0.25 || metadata.ramGb > 1024) throw new Error("RAM requirement is outside the accepted range.");
    if (!Number.isSafeInteger(metadata.priceCents) || metadata.priceCents < 0 || metadata.priceCents > 1_000_000) throw new Error("Price is outside the accepted range.");
    return payload as ModelUploadPayload;
}
