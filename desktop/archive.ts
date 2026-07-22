import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { Readable } from "node:stream";

const ARCHIVE_MAGIC = Buffer.from("HELIOSSLM1", "ascii");
const TRAILER_MAGIC = Buffer.from("HELIOSEND", "ascii");
const AUTH_TAG_BYTES = 16;
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_TRAILER_BYTES = 128 * 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_PLAINTEXT_BYTES = 5 * 1024 ** 4;

type ArchiveHeader = {
    archiveId: string;
    version: number;
    cipher: string;
    keyWrap: string;
    chunkSize: number;
    plaintextSize: number;
    sourceExtension: string;
    ivPrefix: string;
    contentKeyEnvelope: string;
};

type ArchiveTrailer = {
    archiveId: string;
    chunks: number;
    chunkDigests: string[];
    merkleRoot: string;
};

export type VerifiedArchive = {
    archiveId: string;
    encryptedBytes: number;
    plaintextBytes: number;
    chunks: number;
    sourceExtension: string;
};

type Cursor = {
    position: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(bytes: Buffer, label: string): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(bytes.toString("utf8"));
        if (!isRecord(parsed)) throw new Error(`${label} is not an object.`);
        return parsed;
    } catch (error) {
        throw new Error(`Invalid ${label}: ${error instanceof Error ? error.message : "malformed JSON"}`);
    }
}

function parseHeader(value: Record<string, unknown>): ArchiveHeader {
    const header: ArchiveHeader = {
        archiveId: String(value.archiveId ?? ""),
        version: Number(value.version),
        cipher: String(value.cipher ?? ""),
        keyWrap: String(value.keyWrap ?? ""),
        chunkSize: Number(value.chunkSize),
        plaintextSize: Number(value.plaintextSize),
        sourceExtension: String(value.sourceExtension ?? ""),
        ivPrefix: String(value.ivPrefix ?? ""),
        contentKeyEnvelope: String(value.contentKeyEnvelope ?? ""),
    };
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(header.archiveId)) throw new Error("Invalid archive identifier.");
    if (header.version !== 1 || header.cipher !== "AES-256-GCM" || header.keyWrap !== "RSA-OAEP-4096-SHA256") {
        throw new Error("Unsupported archive cryptography.");
    }
    if (!Number.isSafeInteger(header.chunkSize) || header.chunkSize <= 0 || header.chunkSize > MAX_CHUNK_BYTES) {
        throw new Error("Invalid archive chunk size.");
    }
    if (!Number.isSafeInteger(header.plaintextSize) || header.plaintextSize < 0 || header.plaintextSize > MAX_PLAINTEXT_BYTES) {
        throw new Error("Invalid archive plaintext size.");
    }
    if (!/^(gguf|safetensors|onnx)$/.test(header.sourceExtension)) throw new Error("Unsupported source model format.");
    if (Buffer.from(header.ivPrefix, "base64").byteLength !== 8) throw new Error("Invalid archive IV prefix.");
    const envelopeBytes = Buffer.from(header.contentKeyEnvelope, "base64");
    if (envelopeBytes.byteLength < 384 || envelopeBytes.byteLength > 1024) throw new Error("Invalid content key envelope.");
    return header;
}

function parseTrailer(value: Record<string, unknown>): ArchiveTrailer {
    if (!Array.isArray(value.chunkDigests) || value.chunkDigests.some((digest) => typeof digest !== "string")) {
        throw new Error("Invalid archive chunk digest list.");
    }
    return {
        archiveId: String(value.archiveId ?? ""),
        chunks: Number(value.chunks),
        chunkDigests: value.chunkDigests,
        merkleRoot: String(value.merkleRoot ?? ""),
    };
}

async function readExactly(
    handle: Awaited<ReturnType<typeof open>>,
    length: number,
    cursor: Cursor,
    label: string,
): Promise<Buffer> {
    const output = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
        const { bytesRead } = await handle.read(output, offset, length - offset, cursor.position + offset);
        if (bytesRead === 0) throw new Error(`Truncated archive while reading ${label}.`);
        offset += bytesRead;
    }
    cursor.position += length;
    return output;
}

async function readUint32(
    handle: Awaited<ReturnType<typeof open>>,
    cursor: Cursor,
    label: string,
): Promise<number> {
    return (await readExactly(handle, 4, cursor, label)).readUInt32BE(0);
}

async function readArchiveHeader(
    handle: Awaited<ReturnType<typeof open>>,
    cursor: Cursor,
): Promise<ArchiveHeader> {
    const magic = await readExactly(handle, ARCHIVE_MAGIC.byteLength, cursor, "magic");
    if (!magic.equals(ARCHIVE_MAGIC)) throw new Error("Not a Helios encrypted model archive.");
    const headerLength = await readUint32(handle, cursor, "header length");
    if (headerLength === 0 || headerLength > MAX_HEADER_BYTES) throw new Error("Invalid archive header length.");
    return parseHeader(parseJsonRecord(await readExactly(handle, headerLength, cursor, "header"), "archive header"));
}

function timingSafeTextEqual(left: string, right: string): boolean {
    const leftBytes = Buffer.from(left, "utf8");
    const rightBytes = Buffer.from(right, "utf8");
    return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(leftBytes, rightBytes);
}

export async function verifyEncryptedArchive(archivePath: string): Promise<VerifiedArchive> {
    const archiveStat = await stat(archivePath);
    if (!archiveStat.isFile()) throw new Error("Encrypted model archive is not a regular file.");
    const handle = await open(archivePath, "r");
    const cursor = { position: 0 };
    const computedDigests: Buffer[] = [];
    try {
        const header = await readArchiveHeader(handle, cursor);
        while (true) {
            const chunkLength = await readUint32(handle, cursor, "chunk length");
            if (chunkLength === 0) break;
            if (chunkLength <= AUTH_TAG_BYTES || chunkLength > header.chunkSize + AUTH_TAG_BYTES) {
                throw new Error("Invalid encrypted chunk length.");
            }
            const ciphertext = await readExactly(handle, chunkLength, cursor, "encrypted chunk");
            computedDigests.push(createHash("sha256").update(ciphertext).digest());
        }

        const trailerMagic = await readExactly(handle, TRAILER_MAGIC.byteLength, cursor, "trailer magic");
        if (!trailerMagic.equals(TRAILER_MAGIC)) throw new Error("Invalid archive trailer marker.");
        const trailerLength = await readUint32(handle, cursor, "trailer length");
        if (trailerLength === 0 || trailerLength > MAX_TRAILER_BYTES) throw new Error("Invalid archive trailer length.");
        const trailer = parseTrailer(parseJsonRecord(
            await readExactly(handle, trailerLength, cursor, "trailer"),
            "archive trailer",
        ));
        if (cursor.position !== archiveStat.size) throw new Error("Unexpected data after archive trailer.");
        if (trailer.archiveId !== header.archiveId || trailer.chunks !== computedDigests.length) {
            throw new Error("Archive header and trailer do not agree.");
        }
        const expectedChunks = Math.ceil(header.plaintextSize / header.chunkSize);
        if (computedDigests.length !== expectedChunks || trailer.chunkDigests.length !== expectedChunks) {
            throw new Error("Archive chunk count does not match its declared plaintext size.");
        }
        for (let index = 0; index < computedDigests.length; index += 1) {
            const computedDigest = computedDigests[index];
            const declaredDigest = trailer.chunkDigests[index];
            if (!computedDigest || !declaredDigest || !timingSafeTextEqual(computedDigest.toString("base64"), declaredDigest)) {
                throw new Error(`Encrypted chunk ${index} failed integrity verification.`);
            }
        }
        const merkleRoot = createHash("sha256").update(Buffer.concat(computedDigests)).digest("base64");
        if (!timingSafeTextEqual(merkleRoot, trailer.merkleRoot)) throw new Error("Archive root digest is invalid.");
        return {
            archiveId: header.archiveId,
            encryptedBytes: archiveStat.size,
            plaintextBytes: header.plaintextSize,
            chunks: computedDigests.length,
            sourceExtension: header.sourceExtension,
        };
    } finally {
        await handle.close();
    }
}

function chunkIv(prefix: Buffer, index: number): Buffer {
    const iv = Buffer.alloc(12);
    prefix.copy(iv, 0);
    iv.writeUInt32BE(index, 8);
    return iv;
}

export function createDecryptedModelStream(archivePath: string, contentKey: Buffer): Readable {
    if (contentKey.byteLength !== 32) throw new Error("Content key must be 256 bits.");
    const guardedKey = Buffer.from(contentKey);
    return Readable.from((async function* decryptArchive() {
        const handle = await open(archivePath, "r");
        const cursor = { position: 0 };
        try {
            const header = await readArchiveHeader(handle, cursor);
            const ivPrefix = Buffer.from(header.ivPrefix, "base64");
            let chunkIndex = 0;
            let plaintextBytes = 0;
            while (true) {
                const chunkLength = await readUint32(handle, cursor, "chunk length");
                if (chunkLength === 0) break;
                if (chunkLength <= AUTH_TAG_BYTES || chunkLength > header.chunkSize + AUTH_TAG_BYTES) {
                    throw new Error("Invalid encrypted chunk length.");
                }
                const encryptedChunk = await readExactly(handle, chunkLength, cursor, "encrypted chunk");
                const ciphertext = encryptedChunk.subarray(0, -AUTH_TAG_BYTES);
                const authTag = encryptedChunk.subarray(-AUTH_TAG_BYTES);
                const decipher = createDecipheriv("aes-256-gcm", guardedKey, chunkIv(ivPrefix, chunkIndex));
                decipher.setAuthTag(authTag);
                const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
                plaintextBytes += plaintext.byteLength;
                if (plaintextBytes > header.plaintextSize) throw new Error("Decrypted model exceeds its declared size.");
                yield plaintext;
                chunkIndex += 1;
            }
            if (plaintextBytes !== header.plaintextSize) throw new Error("Decrypted model size does not match the archive header.");
        } finally {
            guardedKey.fill(0);
            await handle.close();
        }
    })());
}
