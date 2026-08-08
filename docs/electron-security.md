# Helios local desktop security boundary

The Electron application is a desktop-first Helios runtime. It loads bundled renderer assets from
`dist-electron/renderer/` and does not load the marketplace, Vercel, Convex, a remote gateway, or any
other hosted UI. No `.env` file is required to start the app or run inference.

## Process boundary

- The renderer is sandboxed with context isolation enabled and Node.js, webviews, downloads,
  permissions, navigation, and new windows disabled.
- Its Content Security Policy uses `connect-src 'none'`, so prompts, responses, files, and telemetry
  cannot be sent over the network by renderer code.
- A narrow preload bridge exposes model lifecycle operations, runtime status, Hermes events,
  cancellation, a native project-folder chooser, access-policy selection, and approval decisions. It
  exposes no generic IPC, filesystem, shell, plaintext model stream, or network primitive.
- Every IPC handler verifies the exact top-level local renderer and rejects subframes or other
  `webContents`.

## Local inference

Electron's main process owns the llama.cpp lifecycle. It discovers an installed `llama-server`, starts
it on an ephemeral `127.0.0.1` port, and protects the server with a random 256-bit API token stored in a
mode-`0600` temporary file. The token never crosses the preload bridge and is removed when the server
stops.

Hermes sends OpenAI-compatible streaming requests from the main process to that loopback endpoint.
Prompts and responses do not pass through Vercel, Cloudflare, Convex, Ollama, or a browser WebSocket.
The main process persists owner-only plan, tool-trace, result, and terminal-error records beneath
Electron application data. These records intentionally include bounded local evidence needed to audit
an agent run, and never leave the machine through the renderer.

Automatic runs use a validated manager → specialist → critic DAG. Planner JSON is exact-schema
validated, dependencies must be acyclic, every node has bounded tools/tokens/time, and the independent
critic must return one exact first-line verdict. A failed deterministic command or mutation remains a
blocker until that exact action succeeds; model prose cannot override it. Security-audit graphs are
structurally read-only.

The agent tool surface can list/read/search files, create directories, atomically write or patch text,
inspect Git state, and run commands inside a project selected through the native directory chooser.
Absolute paths, traversal, symlink escapes, oversized data, unsupported tools, unsatisfied
dependencies, and over-budget work are rejected. Commands use a sanitized non-login shell, timeout,
output cap, cancellation, process-tree termination, and risk classification.

Access policy is explicit:

- **Ask** requests approval for mutations and every command.
- **Project** permits project-scoped file changes but requests approval for every command.
- **Full** is session-only, requires a native confirmation, and omits routine project-file
  approvals. Every shell command still requires exact-action approval.

The project and policy cannot change while a run is active. Prompt text never grants a new filesystem
root.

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
- strict local DAG planning, model routing, evidence, and one bounded critic revision;
- native project grants and approval-gated local agent tools;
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
