# Helios local desktop security boundary

The Electron application is a desktop-first Helios runtime. It loads bundled renderer assets from
`dist-electron/renderer/` and does not load the marketplace, Vercel, Convex, a remote gateway, or any
other hosted UI. No `.env` file is required to start the app or run inference.

## Process boundary

- The renderer is sandboxed with context isolation enabled and Node.js, webviews, downloads,
  permissions, navigation, and new windows disabled.
- Its Content Security Policy uses `connect-src 'none'`, so prompts, responses, files, and telemetry
  cannot be sent over the network by renderer code.
- A narrow preload bridge exposes model download/start/stop operations, runtime status, Hermes
  streaming, cancellation, and the local models folder. It exposes no generic IPC, filesystem, shell,
  plaintext model stream, or network primitive.
- Every IPC handler verifies the exact top-level local renderer and rejects subframes or other
  `webContents`.

## Local inference

Electron's main process owns the llama.cpp lifecycle. It discovers an installed `llama-server`, starts
it on an ephemeral `127.0.0.1` port, and protects the server with a random 256-bit API token stored in a
mode-`0600` temporary file. The token never crosses the preload bridge and is removed when the server
stops.

Hermes sends OpenAI-compatible streaming requests from the main process to that loopback endpoint.
Prompts and responses do not pass through Vercel, Cloudflare, Convex, Ollama, or a browser WebSocket.
The local run ledger records only execution metadata such as model ID, mode, character counts, token
usage, duration, and execution location; it does not persist prompt or response text.

Hermes Coder and Hermes Triage can use a deliberately small local tool surface for creating
directories and reading, writing, or listing UTF-8 files inside the private Helios workspace. The
runtime rejects absolute paths, traversal, symbolic-link escapes, oversized arguments/files,
unsupported tools, shell execution, and destructive filesystem actions. Tool results are fed back to
the local model so it can report verified actions instead of claiming that unexecuted work succeeded.

## Model acquisition and storage

The app contains a fixed model registry with:

- an HTTPS Hugging Face repository and exact GGUF filename;
- declared byte length;
- pinned SHA-256 digest;
- family, role, RAM estimate, capabilities, and license.

Downloads are initiated from the Electron UI and performed by the main process. Redirects are accepted
only when the final host remains within trusted Hugging Face domains. A model becomes installable only
after its received byte length and SHA-256 digest match the pinned release. Partial files use a
private resumable `.part` path and model files/manifests are written with owner-only permissions in
Electron application data. Before every llama.cpp launch, Helios validates the approved manifest,
file length, and full SHA-256 digest again.

For an exact approved artifact already present in Ollama storage, Helios can import it without another
network transfer. The import path validates Ollama's manifest, pinned byte length, and full digest
before using a copy-on-write clone in the private Helios model store.

These models are open GGUF releases intended for local execution. They are not represented as
device-owner-resistant DRM. A user or administrator controlling the machine can inspect model files
and process memory. The earlier encrypted marketplace archive code remains available for licensed
artifact-delivery work, but it is not the execution path for the local public model inventory.

## Local services

The desktop app replaces the hosted demo boundaries with:

- file-backed local run metadata instead of Convex;
- Electron IPC instead of the browser WebSocket compatibility gateway;
- in-process Hermes mode and policy selection;
- bounded local workspace tools with no shell or delete primitive;
- a token-protected llama.cpp chat server on loopback;
- an optional token-protected BGE embedding server on loopback;
- application-data workspaces and model storage.

External write-back, remote research, payments, and marketplace account features are deliberately not
started inside the local runtime. They require separate, explicit user authorization and credentials.

## Commands

```bash
bun run desktop:compile
bun run test:desktop
bun run desktop:dev
bun run desktop:package:dir
bun run desktop:package
```

Production installers must still be code-signed and notarized with the publisher's Apple and Windows
identities. The build does not embed signing credentials.
