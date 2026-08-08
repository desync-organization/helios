# Helios SLM marketplace security boundary

The marketplace stores and distributes only `HELIOSSLM1` archives. A developer's browser generates a unique AES-256-GCM content key, encrypts every model chunk independently, wraps the content key to the broker's RSA-OAEP public key, and uploads the resulting ciphertext directly to private object storage. Source weights are not sent through a Next.js function.

## Release gate

Every upload starts in `quarantined`. Publishing is denied unless all of the following produce immutable evidence tied to the archive digest:

1. archive framing, chunk authentication tags, content length, and digest-tree verification;
2. an allowlisted non-pickle format parser (GGUF, SafeTensors, or ONNX);
3. ClamAV, reviewed YARA rules, secret scanning, unsafe-opcode checks, and an SBOM;
4. license, upstream model revision, dataset provenance, and distribution-rights evidence;
5. a network-denied ephemeral sandbox run with CPU, memory, filesystem, and time limits;
6. prompt probes for tool abuse, data exfiltration, hidden triggers, and resource exhaustion;
7. independent human review and a release-manifest signature.

The Python artifact scanner fails closed when required scanners are unavailable. Production workers must decrypt only inside a disposable, isolated workload; plaintext volumes and keys must be destroyed at the end of the job. A Vercel function is not an appropriate sandbox for multi-gigabyte model review.

## Delivery

An authenticated buyer registers a desktop RSA public key. The entitlement route revalidates the user's database role and purchase, unwraps the content key in the key broker, wraps it to that device, and creates a five-minute signed GET URL for the private ciphertext object. The object URL is useful only with the separately wrapped device key.

The Electron main process owns model networking and key operations. The renderer never receives the content key. Ciphertext chunks may be persisted under the app's user-data directory; decrypted chunks must be passed directly to the inference process and never written to disk.

## Honest limitation

No client-side system can guarantee that usable model weights are impossible to extract from a device controlled by an attacker. OS key protection, renderer isolation, attestation, revocation, and short grants reduce exposure; a confidential server-side inference service is required when the device owner must not be able to access plaintext weights.
