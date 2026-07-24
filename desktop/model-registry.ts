export type LocalModelDefinition = {
    id: string;
    name: string;
    family: string;
    role: "fast" | "planner" | "coder" | "embedding";
    repository: string;
    fileName: string;
    sourceUrl: string;
    sha256: string;
    sizeBytes: number;
    ramGb: number;
    contextTokens: number;
    capabilities: string[];
    license: string;
    acceptedLocalArtifacts?: Array<{
        source: "ollama";
        manifestPath: string;
        sha256: string;
        sizeBytes: number;
    }>;
};

export const localModelRegistry: readonly LocalModelDefinition[] = [
    {
        id: "hermes-web-1b",
        name: "Hermes Web 1B",
        family: "Gemma 3 1B IT",
        role: "fast",
        repository: "ggml-org/gemma-3-1b-it-GGUF",
        fileName: "gemma-3-1b-it-Q4_K_M.gguf",
        sourceUrl: "https://huggingface.co/ggml-org/gemma-3-1b-it-GGUF/resolve/main/gemma-3-1b-it-Q4_K_M.gguf",
        sha256: "8ccc5cd1f1b3602548715ae25a66ed73fd5dc68a210412eea643eb20eb75a135",
        sizeBytes: 806_058_240,
        ramGb: 2.5,
        contextTokens: 8_192,
        capabilities: ["HTML", "CSS", "JavaScript", "fast chat"],
        license: "Gemma",
    },
    {
        id: "hermes-triage-4b",
        name: "Hermes Triage 4B",
        family: "Qwen3 4B",
        role: "planner",
        repository: "Qwen/Qwen3-4B-GGUF",
        fileName: "Qwen3-4B-Q4_K_M.gguf",
        sourceUrl: "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf",
        sha256: "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5",
        sizeBytes: 2_497_280_256,
        ramGb: 5,
        contextTokens: 16_384,
        capabilities: ["planning", "triage", "review", "tool selection"],
        license: "Apache-2.0",
    },
    {
        id: "hermes-coder-7b",
        name: "Hermes Coder 7B",
        family: "Qwen2.5 Coder 7B Instruct",
        role: "coder",
        repository: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
        fileName: "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
        sourceUrl: "https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/qwen2.5-coder-7b-instruct-q4_k_m.gguf",
        sha256: "509287f78cb4d4cf6b3843734733b914b2c158e43e22a7f4bf5e963800894d3c",
        sizeBytes: 4_683_073_536,
        ramGb: 8,
        contextTokens: 16_384,
        capabilities: ["code generation", "patches", "debugging", "tests"],
        license: "Apache-2.0",
        acceptedLocalArtifacts: [{
            source: "ollama",
            manifestPath: "registry.ollama.ai/library/qwen2.5-coder/7b",
            sha256: "60e05f2100071479f596b964f89f510f057ce397ea22f2833a0cfe029bfc2463",
            sizeBytes: 4_683_074_048,
        }],
    },
    {
        id: "semantic-scout",
        name: "Semantic Scout",
        family: "BGE Small EN v1.5",
        role: "embedding",
        repository: "ggml-org/bge-small-en-v1.5-Q8_0-GGUF",
        fileName: "bge-small-en-v1.5-q8_0.gguf",
        sourceUrl: "https://huggingface.co/ggml-org/bge-small-en-v1.5-Q8_0-GGUF/resolve/main/bge-small-en-v1.5-q8_0.gguf",
        sha256: "f046db1dc724cf4f6f0a0c5917e922823b73eb1d27b8f9a9c2797f7866974804",
        sizeBytes: 36_685_152,
        ramGb: 1,
        contextTokens: 2_048,
        capabilities: ["embeddings", "semantic search", "deduplication"],
        license: "MIT",
    },
];

export function getLocalModelDefinition(modelId: string): LocalModelDefinition {
    const model = localModelRegistry.find((candidate) => candidate.id === modelId);
    if (!model) throw new Error("Unknown local model.");
    return model;
}
