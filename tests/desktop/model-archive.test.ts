import { afterEach, describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDecryptedModelStream, verifyEncryptedArchive } from "../../desktop/archive";

const temporaryDirectories: string[] = [];

function uint32(value: number): Buffer {
    const output = Buffer.alloc(4);
    output.writeUInt32BE(value);
    return output;
}

function buildArchive(plaintext: Buffer, key: Buffer): Buffer {
    const archiveId = randomUUID();
    const ivPrefix = randomBytes(8);
    const iv = Buffer.concat([ivPrefix, Buffer.alloc(4)]);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encryptedChunk = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const chunkDigest = createHash("sha256").update(encryptedChunk).digest();
    const header = Buffer.from(JSON.stringify({
        archiveId,
        version: 1,
        cipher: "AES-256-GCM",
        keyWrap: "RSA-OAEP-4096-SHA256",
        chunkSize: 4 * 1024 * 1024,
        plaintextSize: plaintext.byteLength,
        sourceExtension: "gguf",
        ivPrefix: ivPrefix.toString("base64"),
        contentKeyEnvelope: randomBytes(512).toString("base64"),
    }));
    const trailer = Buffer.from(JSON.stringify({
        archiveId,
        chunks: 1,
        chunkDigests: [chunkDigest.toString("base64")],
        merkleRoot: createHash("sha256").update(chunkDigest).digest("base64"),
    }));
    return Buffer.concat([
        Buffer.from("HELIOSSLM1"),
        uint32(header.byteLength),
        header,
        uint32(encryptedChunk.byteLength),
        encryptedChunk,
        uint32(0),
        Buffer.from("HELIOSEND"),
        uint32(trailer.byteLength),
        trailer,
    ]);
}

async function archiveFixture(plaintext: Buffer): Promise<{ archivePath: string; key: Buffer }> {
    const directory = await mkdtemp(path.join(tmpdir(), "helios-desktop-test-"));
    temporaryDirectories.push(directory);
    const archivePath = path.join(directory, "model.hels");
    const key = randomBytes(32);
    await writeFile(archivePath, buildArchive(plaintext, key), { mode: 0o600 });
    return { archivePath, key };
}

async function readStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
}

afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe("desktop encrypted model archive", () => {
    test("persists ciphertext and decrypts only through the in-memory stream", async () => {
        const plaintext = Buffer.from("copyright-sensitive-model-weights".repeat(2048));
        const { archivePath, key } = await archiveFixture(plaintext);
        const archivedBytes = await readFile(archivePath);

        expect(archivedBytes.includes(plaintext)).toBe(false);
        const verified = await verifyEncryptedArchive(archivePath);
        expect(verified.plaintextBytes).toBe(plaintext.byteLength);
        expect(await readStream(createDecryptedModelStream(archivePath, key))).toEqual(plaintext);
        key.fill(0);
    });

    test("rejects ciphertext tampering before installation", async () => {
        const { archivePath, key } = await archiveFixture(Buffer.from("sensitive-weights".repeat(512)));
        const archive = await readFile(archivePath);
        const headerLength = archive.readUInt32BE(10);
        const firstCiphertextOffset = 10 + 4 + headerLength + 4;
        archive[firstCiphertextOffset] ^= 0xff;
        await writeFile(archivePath, archive, { mode: 0o600 });

        await expect(verifyEncryptedArchive(archivePath)).rejects.toThrow("integrity verification");
        key.fill(0);
    });

    test("rejects a wrong device content key at the authenticated decryption boundary", async () => {
        const { archivePath, key } = await archiveFixture(Buffer.from("private-model".repeat(512)));
        const wrongKey = randomBytes(32);

        await expect(readStream(createDecryptedModelStream(archivePath, wrongKey))).rejects.toThrow();
        key.fill(0);
        wrongKey.fill(0);
    });
});
