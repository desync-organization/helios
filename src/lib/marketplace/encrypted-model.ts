const ARCHIVE_MAGIC = "HELIOSSLM1";
const TRAILER_MAGIC = "HELIOSEND";
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

type UploadMetadata = {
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

type PreparedEncryptedModel = {
    stream: ReadableStream<Uint8Array>;
    clientPayload: string;
    archiveName: string;
};

function encodeUint32(value: number): Uint8Array {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
        output.set(part, offset);
        offset += part.byteLength;
    }
    return output;
}

function toBase64(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function createChunkIv(prefix: Uint8Array, index: number): Uint8Array {
    const iv = new Uint8Array(12);
    iv.set(prefix, 0);
    new DataView(iv.buffer).setUint32(8, index, false);
    return iv;
}

function safeArchiveName(name: string): string {
    const normalized = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return `${normalized || "model"}-${crypto.randomUUID()}.hels`;
}

export async function prepareEncryptedModel(
    file: File,
    metadata: UploadMetadata,
    brokerPublicKey: JsonWebKey,
    onEncryptProgress: (percent: number) => void,
): Promise<PreparedEncryptedModel> {
    if (!metadata.rightsConfirmed) throw new Error("Copyright and distribution rights must be confirmed.");
    if (!/^.+\.(gguf|safetensors|onnx)$/i.test(file.name)) {
        throw new Error("Only GGUF, SafeTensors, and ONNX source artifacts are accepted.");
    }

    const contentKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const rawContentKey = new Uint8Array(await crypto.subtle.exportKey("raw", contentKey));
    const importedBrokerKey = await crypto.subtle.importKey(
        "jwk",
        brokerPublicKey,
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"],
    );
    const encryptedKey = new Uint8Array(await crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        importedBrokerKey,
        rawContentKey,
    ));
    rawContentKey.fill(0);

    const ivPrefix = crypto.getRandomValues(new Uint8Array(8));
    const archiveId = crypto.randomUUID();
    const archiveName = safeArchiveName(metadata.name);
    const header = {
        archiveId,
        version: 1,
        cipher: "AES-256-GCM",
        keyWrap: "RSA-OAEP-4096-SHA256",
        chunkSize: DEFAULT_CHUNK_SIZE,
        plaintextSize: file.size,
        sourceExtension: file.name.split(".").pop()?.toLowerCase(),
        ivPrefix: toBase64(ivPrefix),
        contentKeyEnvelope: toBase64(encryptedKey),
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const preamble = concatBytes(
        new TextEncoder().encode(ARCHIVE_MAGIC),
        encodeUint32(headerBytes.byteLength),
        headerBytes,
    );
    const chunkDigests: string[] = [];
    let chunkIndex = 0;
    let sourceOffset = 0;
    let started = false;

    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (!started) {
                started = true;
                controller.enqueue(preamble);
                return;
            }

            if (sourceOffset < file.size) {
                const end = Math.min(sourceOffset + DEFAULT_CHUNK_SIZE, file.size);
                const plaintext = await file.slice(sourceOffset, end).arrayBuffer();
                const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
                    { name: "AES-GCM", iv: createChunkIv(ivPrefix, chunkIndex).buffer as ArrayBuffer, tagLength: 128 },
                    contentKey,
                    plaintext,
                ));
                const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", ciphertext));
                chunkDigests.push(toBase64(digest));
                controller.enqueue(concatBytes(encodeUint32(ciphertext.byteLength), ciphertext));
                sourceOffset = end;
                chunkIndex += 1;
                onEncryptProgress(Math.round((sourceOffset / file.size) * 100));
                return;
            }

            const digestBytes = concatBytes(...chunkDigests.map((digest) => {
                const binary = atob(digest);
                return Uint8Array.from(binary, (character) => character.charCodeAt(0));
            }));
            const merkleRoot = new Uint8Array(await crypto.subtle.digest("SHA-256", digestBytes.buffer as ArrayBuffer));
            const trailer = new TextEncoder().encode(JSON.stringify({
                archiveId,
                chunks: chunkIndex,
                chunkDigests,
                merkleRoot: toBase64(merkleRoot),
            }));
            controller.enqueue(concatBytes(
                encodeUint32(0),
                new TextEncoder().encode(TRAILER_MAGIC),
                encodeUint32(trailer.byteLength),
                trailer,
            ));
            controller.close();
        },
    });

    return {
        stream,
        archiveName,
        clientPayload: JSON.stringify({
            archiveId,
            contentKeyEnvelope: header.contentKeyEnvelope,
            metadata,
        }),
    };
}

export const encryptedModelFormat = {
    archiveMagic: ARCHIVE_MAGIC,
    trailerMagic: TRAILER_MAGIC,
    chunkSize: DEFAULT_CHUNK_SIZE,
} as const;
