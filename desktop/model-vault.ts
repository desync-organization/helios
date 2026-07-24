import {
    constants,
    createPrivateKey,
    generateKeyPairSync,
    privateDecrypt,
    randomUUID,
} from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { safeStorage, type Session } from "electron";
import { createDecryptedModelStream, verifyEncryptedArchive } from "./archive.js";

const MAX_ARCHIVE_BYTES = 5 * 1024 ** 4 + 256 * 1024 ** 2;
const GRANT_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 6 * 60 * 60 * 1000;

type InstalledDesktopModel = {
    slug: string;
    archiveId: string;
    encryptedBytes: number;
    plaintextBytes: number;
    installedAt: string;
};

type VaultModelStatus = {
    slug: string;
    state: "downloading" | "verifying" | "installed";
    progress: number;
    message: string;
};

type DeviceIdentity = {
    version: 1;
    deviceId: string;
    publicKeyPem: string;
    encryptedPrivateKey: string;
    createdAt: string;
};

type ModelGrant = {
    grantId: string;
    modelSlug: string;
    downloadUrl: string;
    wrappedContentKey: string;
    keyAlgorithm: "RSA-OAEP-SHA256";
    manifestSignature: string | null;
    expiresAt: string;
};

type StoredModelManifest = InstalledDesktopModel & {
    version: 1;
    archiveFile: string;
    deviceId: string;
    wrappedContentKey: string;
    manifestSignature: string | null;
};

type VaultOptions = {
    userDataPath: string;
    marketplaceOrigin: string;
    session: Session;
    onStatus: (status: VaultModelStatus) => void;
};

function assertSlug(value: string): string {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 80) throw new Error("Invalid model slug.");
    return value;
}

function assertHttpsOrigin(value: string): string {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/") {
        throw new Error("The marketplace origin must be an HTTPS origin.");
    }
    return parsed.origin;
}

function assertBlobDownloadUrl(value: string): URL {
    const parsed = new URL(value);
    if (
        parsed.protocol !== "https:"
        || parsed.username
        || parsed.password
        || !parsed.hostname.endsWith(".blob.vercel-storage.com")
    ) {
        throw new Error("The model grant returned an untrusted artifact URL.");
    }
    return parsed;
}

function parseGrant(value: unknown, expectedSlug: string): ModelGrant {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid model grant response.");
    const record = value as Record<string, unknown>;
    const grant: ModelGrant = {
        grantId: String(record.grantId ?? ""),
        modelSlug: String(record.modelSlug ?? ""),
        downloadUrl: String(record.downloadUrl ?? ""),
        wrappedContentKey: String(record.wrappedContentKey ?? ""),
        keyAlgorithm: String(record.keyAlgorithm ?? "") as ModelGrant["keyAlgorithm"],
        manifestSignature: record.manifestSignature == null ? null : String(record.manifestSignature),
        expiresAt: String(record.expiresAt ?? ""),
    };
    if (!/^[0-9a-f-]{36}$/i.test(grant.grantId) || grant.modelSlug !== expectedSlug) throw new Error("Invalid model grant identity.");
    if (grant.keyAlgorithm !== "RSA-OAEP-SHA256") throw new Error("Unsupported model grant key algorithm.");
    if (Buffer.from(grant.wrappedContentKey, "base64").byteLength !== 512) throw new Error("Invalid device key envelope.");
    if (grant.manifestSignature !== null && grant.manifestSignature.length > 8_192) throw new Error("Invalid manifest signature.");
    const expiresAt = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("The model grant has expired.");
    assertBlobDownloadUrl(grant.downloadUrl);
    return grant;
}

async function writeJsonAtomically(targetPath: string, value: unknown): Promise<void> {
    const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
        await handle.sync();
    } finally {
        await handle.close();
    }
    await rename(temporaryPath, targetPath);
}

function parseIdentity(value: unknown): DeviceIdentity {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid desktop identity.");
    const record = value as Record<string, unknown>;
    const identity: DeviceIdentity = {
        version: Number(record.version) as 1,
        deviceId: String(record.deviceId ?? ""),
        publicKeyPem: String(record.publicKeyPem ?? ""),
        encryptedPrivateKey: String(record.encryptedPrivateKey ?? ""),
        createdAt: String(record.createdAt ?? ""),
    };
    if (identity.version !== 1 || !/^[0-9a-f-]{36}$/i.test(identity.deviceId)) throw new Error("Invalid desktop identity metadata.");
    if (!identity.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") || identity.publicKeyPem.length > 8_000) {
        throw new Error("Invalid desktop public key.");
    }
    if (Buffer.from(identity.encryptedPrivateKey, "base64").byteLength < 32) throw new Error("Invalid protected desktop private key.");
    return identity;
}

function parseStoredManifest(value: unknown): StoredModelManifest {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid installed model manifest.");
    const record = value as Record<string, unknown>;
    const manifest: StoredModelManifest = {
        version: Number(record.version) as 1,
        slug: String(record.slug ?? ""),
        archiveId: String(record.archiveId ?? ""),
        archiveFile: String(record.archiveFile ?? ""),
        deviceId: String(record.deviceId ?? ""),
        wrappedContentKey: String(record.wrappedContentKey ?? ""),
        manifestSignature: record.manifestSignature == null ? null : String(record.manifestSignature),
        encryptedBytes: Number(record.encryptedBytes),
        plaintextBytes: Number(record.plaintextBytes),
        installedAt: String(record.installedAt ?? ""),
    };
    assertSlug(manifest.slug);
    if (manifest.version !== 1 || !/^[0-9a-f-]{36}$/i.test(manifest.archiveId)) throw new Error("Invalid installed model identity.");
    if (manifest.archiveFile !== `${manifest.slug}-${manifest.archiveId}.hels`) throw new Error("Invalid installed model path.");
    if (!Number.isSafeInteger(manifest.encryptedBytes) || manifest.encryptedBytes <= 0) throw new Error("Invalid encrypted model size.");
    if (!Number.isSafeInteger(manifest.plaintextBytes) || manifest.plaintextBytes < 0) throw new Error("Invalid plaintext model size.");
    if (!Number.isFinite(Date.parse(manifest.installedAt))) throw new Error("Invalid model installation time.");
    return manifest;
}

export class ModelVault {
    private readonly vaultPath: string;
    private readonly modelsPath: string;
    private readonly manifestsPath: string;
    private readonly identityPath: string;
    private readonly marketplaceOrigin: string;
    private readonly electronSession: Session;
    private readonly onStatus: VaultOptions["onStatus"];

    constructor(options: VaultOptions) {
        this.vaultPath = path.join(options.userDataPath, "secure-model-vault");
        this.modelsPath = path.join(this.vaultPath, "models");
        this.manifestsPath = path.join(this.vaultPath, "manifests");
        this.identityPath = path.join(this.vaultPath, "device-identity.json");
        this.marketplaceOrigin = assertHttpsOrigin(options.marketplaceOrigin);
        this.electronSession = options.session;
        this.onStatus = options.onStatus;
    }

    async initialize(): Promise<void> {
        await mkdir(this.modelsPath, { recursive: true, mode: 0o700 });
        await mkdir(this.manifestsPath, { recursive: true, mode: 0o700 });
        if (!(await safeStorage.isAsyncEncryptionAvailable())) {
            throw new Error("OS-backed key encryption is unavailable; the model vault will not start.");
        }
        if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") {
            throw new Error("A Linux keyring is required; Electron's plaintext fallback is refused.");
        }
        await this.loadOrCreateIdentity();
    }

    async installModel(inputSlug: string): Promise<InstalledDesktopModel> {
        const slug = assertSlug(inputSlug);
        this.onStatus({ slug, state: "downloading", progress: 0, message: "Requesting a device-bound grant" });
        const identity = await this.loadOrCreateIdentity();
        const grant = await this.requestGrant(slug, identity);
        const temporaryPath = path.join(this.modelsPath, `.${slug}-${randomUUID()}.part`);
        try {
            await this.downloadCiphertext(grant.downloadUrl, temporaryPath, slug);
            this.onStatus({ slug, state: "verifying", progress: 92, message: "Verifying encrypted archive" });
            const verified = await verifyEncryptedArchive(temporaryPath);
            const archiveFile = `${slug}-${verified.archiveId}.hels`;
            const archivePath = path.join(this.modelsPath, archiveFile);
            await rename(temporaryPath, archivePath);
            const manifest: StoredModelManifest = {
                version: 1,
                slug,
                archiveId: verified.archiveId,
                archiveFile,
                deviceId: identity.deviceId,
                wrappedContentKey: grant.wrappedContentKey,
                manifestSignature: grant.manifestSignature,
                encryptedBytes: verified.encryptedBytes,
                plaintextBytes: verified.plaintextBytes,
                installedAt: new Date().toISOString(),
            };
            await writeJsonAtomically(path.join(this.manifestsPath, `${slug}.json`), manifest);
            const result = this.publicManifest(manifest);
            this.onStatus({ slug, state: "installed", progress: 100, message: "Ciphertext installed in the secure vault" });
            return result;
        } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
        }
    }

    async listInstalledModels(): Promise<InstalledDesktopModel[]> {
        const entries = await readdir(this.manifestsPath, { withFileTypes: true });
        const models: InstalledDesktopModel[] = [];
        for (const entry of entries) {
            if (!entry.isFile() || !/^[a-z0-9-]+\.json$/.test(entry.name)) continue;
            try {
                const manifest = parseStoredManifest(JSON.parse(await readFile(path.join(this.manifestsPath, entry.name), "utf8")));
                models.push(this.publicManifest(manifest));
            } catch {
                // A corrupt local manifest is excluded instead of exposing an unsafe path to the renderer.
            }
        }
        return models.sort((left, right) => right.installedAt.localeCompare(left.installedAt));
    }

    async openModelForInference(inputSlug: string): Promise<Readable> {
        const slug = assertSlug(inputSlug);
        const manifest = await this.readManifest(slug);
        const identity = await this.loadOrCreateIdentity();
        if (manifest.deviceId !== identity.deviceId) throw new Error("This model grant belongs to another device.");
        const archivePath = path.join(this.modelsPath, manifest.archiveFile);
        await verifyEncryptedArchive(archivePath);
        const privateKeyBytes = await this.decryptPrivateKey(identity);
        try {
            const contentKey = privateDecrypt({
                key: createPrivateKey({ key: privateKeyBytes, format: "der", type: "pkcs8" }),
                oaepHash: "sha256",
                padding: constants.RSA_PKCS1_OAEP_PADDING,
            }, Buffer.from(manifest.wrappedContentKey, "base64"));
            try {
                return createDecryptedModelStream(archivePath, contentKey);
            } finally {
                contentKey.fill(0);
            }
        } finally {
            privateKeyBytes.fill(0);
        }
    }

    private async loadOrCreateIdentity(): Promise<DeviceIdentity> {
        try {
            return parseIdentity(JSON.parse(await readFile(this.identityPath, "utf8")));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const { publicKey, privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 4096,
            publicExponent: 0x10001,
        });
        const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
        const privateKeyDer = privateKey.export({ type: "pkcs8", format: "der" });
        try {
            const encryptedPrivateKey = await safeStorage.encryptStringAsync(privateKeyDer.toString("base64"));
            const identity: DeviceIdentity = {
                version: 1,
                deviceId: randomUUID(),
                publicKeyPem,
                encryptedPrivateKey: encryptedPrivateKey.toString("base64"),
                createdAt: new Date().toISOString(),
            };
            encryptedPrivateKey.fill(0);
            await writeJsonAtomically(this.identityPath, identity);
            return identity;
        } finally {
            privateKeyDer.fill(0);
        }
    }

    private async decryptPrivateKey(identity: DeviceIdentity): Promise<Buffer> {
        const encrypted = Buffer.from(identity.encryptedPrivateKey, "base64");
        try {
            const decrypted = await safeStorage.decryptStringAsync(encrypted);
            if (decrypted.shouldReEncrypt) {
                const replacement = await safeStorage.encryptStringAsync(decrypted.result);
                identity.encryptedPrivateKey = replacement.toString("base64");
                replacement.fill(0);
                await writeJsonAtomically(this.identityPath, identity);
            }
            const privateKeyBytes = Buffer.from(decrypted.result, "base64");
            if (privateKeyBytes.byteLength < 1024 || privateKeyBytes.byteLength > 8_192) {
                privateKeyBytes.fill(0);
                throw new Error("Invalid protected desktop private key.");
            }
            return privateKeyBytes;
        } finally {
            encrypted.fill(0);
        }
    }

    private async requestGrant(slug: string, identity: DeviceIdentity): Promise<ModelGrant> {
        const cookies = await this.electronSession.cookies.get({ url: this.marketplaceOrigin });
        const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
        const response = await fetch(`${this.marketplaceOrigin}/api/marketplace/models/${encodeURIComponent(slug)}/grant`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
            headers: {
                "Content-Type": "application/json",
                "Origin": this.marketplaceOrigin,
                ...(cookieHeader ? { "Cookie": cookieHeader } : {}),
            },
            body: JSON.stringify({ deviceId: identity.deviceId, devicePublicKey: identity.publicKeyPem }),
        });
        const body: unknown = await response.json().catch(() => ({}));
        if (!response.ok) {
            const message = typeof body === "object" && body !== null && "error" in body
                ? String((body as { error: unknown }).error)
                : "The marketplace rejected the model grant.";
            throw new Error(message);
        }
        return parseGrant(body, slug);
    }

    private async downloadCiphertext(downloadUrl: string, targetPath: string, slug: string): Promise<void> {
        const trustedUrl = assertBlobDownloadUrl(downloadUrl);
        const response = await fetch(trustedUrl, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
        if (!response.ok || !response.body) throw new Error(`Encrypted artifact download failed (${response.status}).`);
        assertBlobDownloadUrl(response.url);
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_ARCHIVE_BYTES) {
            throw new Error("Encrypted artifact has an invalid content length.");
        }
        const filesystem = await statfs(this.modelsPath);
        if (filesystem.bavail * filesystem.bsize < contentLength + 256 * 1024 ** 2) {
            throw new Error("Not enough free disk space for the encrypted model and safety margin.");
        }

        const handle = await open(targetPath, "wx", 0o600);
        const reader = response.body.getReader();
        let received = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (received + value.byteLength > contentLength) throw new Error("Artifact exceeded its declared content length.");
                let offset = 0;
                while (offset < value.byteLength) {
                    const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset, received + offset);
                    if (bytesWritten === 0) throw new Error("Encrypted artifact write made no progress.");
                    offset += bytesWritten;
                }
                received += value.byteLength;
                this.onStatus({
                    slug,
                    state: "downloading",
                    progress: Math.min(90, Math.round((received / contentLength) * 90)),
                    message: "Streaming encrypted model data",
                });
            }
            if (received !== contentLength) throw new Error("Encrypted artifact download was truncated.");
            await handle.sync();
        } finally {
            await reader.cancel().catch(() => undefined);
            await handle.close();
        }
    }

    private async readManifest(slug: string): Promise<StoredModelManifest> {
        return parseStoredManifest(JSON.parse(await readFile(path.join(this.manifestsPath, `${slug}.json`), "utf8")));
    }

    private publicManifest(manifest: StoredModelManifest): InstalledDesktopModel {
        return {
            slug: manifest.slug,
            archiveId: manifest.archiveId,
            encryptedBytes: manifest.encryptedBytes,
            plaintextBytes: manifest.plaintextBytes,
            installedAt: manifest.installedAt,
        };
    }
}
