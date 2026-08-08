export type LocalModelDefinition = {
    id: string;
    name: string;
    family: string;
    role: "fast" | "planner" | "coder" | "embedding";
    repository: string;
    revision: string;
    artifactFormat: "mlx";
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

export const GOOSE_EXECUTION_MODEL_ID = "hermes-goose-coder-7b";

export const localModelRegistry: readonly LocalModelDefinition[] = [
    {
        id: "hermes-triage-0-6b",
        name: "Hermes Triage 0.6B",
        family: "Qwen3 0.6B",
        role: "fast",
        repository: "mlx-community/Qwen3-0.6B-4bit",
        revision: "73e3e38d981303bc594367cd910ea6eb48349da8",
        artifactFormat: "mlx",
        fileName: "hermes-triage-0-6b-mlx",
        sourceUrl: "https://huggingface.co/mlx-community/Qwen3-0.6B-4bit/tree/73e3e38d981303bc594367cd910ea6eb48349da8",
        sha256: "249e7a79e320eb9f61c12ef1352e815ed761b02e1d122bc37e9d7cca775bd598",
        sizeBytes: 351_386_061,
        ramGb: 1.5,
        contextTokens: 16_384,
        capabilities: ["fast triage", "repository inspection", "tool selection", "summaries"],
        license: "Apache-2.0",
    },
    {
        id: "hermes-planner-1-7b",
        name: "Hermes Planner 1.7B",
        family: "Qwen3 1.7B",
        role: "planner",
        repository: "mlx-community/Qwen3-1.7B-4bit",
        revision: "3b1b1768f8f8cf8351c712464f906e86c2b8269e",
        artifactFormat: "mlx",
        fileName: "hermes-planner-1-7b-mlx",
        sourceUrl: "https://huggingface.co/mlx-community/Qwen3-1.7B-4bit/tree/3b1b1768f8f8cf8351c712464f906e86c2b8269e",
        sha256: "a23b610f791b3cce82bfd1e2ef87377fd37763b98a8ef0ffbc14375b6d46695e",
        sizeBytes: 984_015_687,
        ramGb: 3.5,
        contextTokens: 16_384,
        capabilities: ["DAG planning", "orchestration", "policy review", "independent criticism"],
        license: "Apache-2.0",
    },
    {
        id: "hermes-coder-1-5b",
        name: "Hermes Coder 1.5B",
        family: "Qwen2.5 Coder 1.5B Instruct",
        role: "coder",
        repository: "mlx-community/Qwen2.5-Coder-1.5B-Instruct-4bit",
        revision: "b3252a2f97102b1fb1571fec2c9b27219a8536be",
        artifactFormat: "mlx",
        fileName: "hermes-coder-1-5b-mlx",
        sourceUrl: "https://huggingface.co/mlx-community/Qwen2.5-Coder-1.5B-Instruct-4bit/tree/b3252a2f97102b1fb1571fec2c9b27219a8536be",
        sha256: "c407a83c876c3ca71bc77c8526704d71258e6fabcc125e3f3bbe86ec88dacfb5",
        sizeBytes: 880_172_100,
        ramGb: 3,
        contextTokens: 16_384,
        capabilities: ["code generation", "patches", "debugging", "tests"],
        license: "Apache-2.0",
    },
    {
        id: GOOSE_EXECUTION_MODEL_ID,
        name: "Hermes Goose Coder 7B",
        family: "Qwen2.5 Coder 7B Instruct",
        role: "coder",
        repository: "mlx-community/Qwen2.5-Coder-7B-Instruct-4bit",
        revision: "019cc73c45c770444708a6dd8690c66243cc5c80",
        artifactFormat: "mlx",
        fileName: "hermes-goose-coder-7b-mlx",
        sourceUrl: "https://huggingface.co/mlx-community/Qwen2.5-Coder-7B-Instruct-4bit/tree/019cc73c45c770444708a6dd8690c66243cc5c80",
        sha256: "4b743da77bb1363925e4160adec94a6b77cbb73ac93467a4da98c146482d4c28",
        sizeBytes: 4_295_890_004,
        ramGb: 9,
        contextTokens: 16_384,
        capabilities: [
            "autonomous tool use",
            "code generation",
            "repository editing",
            "test-driven verification",
        ],
        license: "Apache-2.0",
    },
    {
        id: "hermes-goose-4b",
        name: "Hermes Goose 4B",
        family: "Qwen3 4B Instruct 2507",
        role: "coder",
        repository: "mlx-community/Qwen3-4B-Instruct-2507-4bit",
        revision: "50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b",
        artifactFormat: "mlx",
        fileName: "hermes-goose-4b-mlx",
        sourceUrl: "https://huggingface.co/mlx-community/Qwen3-4B-Instruct-2507-4bit/tree/50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b",
        sha256: "dab064486e552b1ef0a16aa91738c00a43e576ebdc39f4b92776940abc7d0ee8",
        sizeBytes: 2_278_972_236,
        ramGb: 6,
        contextTokens: 16_384,
        capabilities: [
            "autonomous tool use",
            "code generation",
            "repository editing",
            "verification",
        ],
        license: "Apache-2.0",
    },
];

export function getLocalModelDefinition(modelId: string): LocalModelDefinition {
    const model = localModelRegistry.find((candidate) => candidate.id === modelId);
    if (!model) throw new Error("Unknown local model.");
    return model;
}
