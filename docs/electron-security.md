# Helios Electron security boundary

The desktop client loads only `https://helios-slms.vercel.app` in a sandboxed renderer. The renderer has no Node.js integration, cannot create webviews, cannot request device permissions, and receives only three narrow bridge functions: install a named model, list installed model metadata, and observe sanitized download progress.

## Encrypted delivery

1. A developer's browser creates a random AES-256-GCM content key and encrypts the source model in independently authenticated 4 MiB chunks before upload.
2. Private Vercel Blob storage and its CDN receive only the `.hels` ciphertext archive. The content key is wrapped to the marketplace broker's RSA-4096 public key.
3. After authentication, entitlement, and release checks, the broker unwraps the content key in memory and immediately re-wraps it to the desktop device's RSA-4096 public key. The plaintext key buffer is zeroed after use.
4. Electron downloads the signed, five-minute Blob grant directly into its application-data vault. A partial download uses a private temporary file and becomes installable only after archive framing, chunk digests, root digest, declared size, and format checks pass.
5. The device private key is encrypted through Electron `safeStorage` and the operating system key provider. Linux startup fails closed if Electron selects its `basic_text` fallback.
6. The app decrypts a model only as an authenticated in-memory stream in the main process. No bridge method exposes that stream to the renderer and no plaintext model file is written to disk.

The packaged app also disables Electron's Run-as-Node behavior, Node environment options, CLI inspection, and extra `file:` privileges. It enables encrypted cookies, ASAR integrity validation, and ASAR-only application loading through Electron fuses.

## Trust boundary

This design protects artifacts in transit, in object storage/CDN, and at rest in the Electron app-data directory. It also prevents ordinary renderer JavaScript from accessing keys or plaintext. It does **not** make extraction mathematically impossible on an owner-controlled or compromised machine: an administrator, debugger, malicious kernel, compromised inference runtime, or process-memory capture can observe plaintext while inference is occurring. Hardware-backed non-exportable keys, signed/notarized releases, runtime attestation, and a sandboxed native inference worker are recommended before representing the client as DRM or as resistant to a hostile device owner.

## Commands

```bash
bun run desktop:compile
bun run test:desktop
bun run desktop:dev
bun run desktop:package:dir
bun run desktop:package
```

Production installers must be code-signed and notarized with the publisher's Apple and Windows identities. The build intentionally does not embed signing credentials.
