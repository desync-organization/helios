export type MarketplaceModel = {
    slug: string;
    name: string;
    baseModel: string;
    publisher: string;
    version: string;
    parameterCount: string;
    quantization: string;
    format: "GGUF" | "GGUF LoRA";
    capabilities: string[];
    storageGb: number;
    ramGb: number;
    contextWindow: string;
    priceCents: number;
    license: string;
    availability: "Registry preview" | "Private beta";
    summary: string;
};

export const marketplaceModels: MarketplaceModel[] = [
    {
        slug: "hermes-html-1b",
        name: "Hermes HTML",
        baseModel: "google/gemma-3-1b-it",
        publisher: "Helios Labs",
        version: "1.0.0-rc1",
        parameterCount: "1B + LoRA",
        quantization: "Q4_K_M",
        format: "GGUF LoRA",
        capabilities: ["Semantic HTML", "Accessibility", "Component markup"],
        storageGb: 0.9,
        ramGb: 2.5,
        contextWindow: "4K",
        priceCents: 900,
        license: "Gemma Terms + commercial adapter license",
        availability: "Private beta",
        summary: "A narrow frontend specialist for accessible, production-oriented markup.",
    },
    {
        slug: "hermes-css-1b",
        name: "Hermes CSS",
        baseModel: "google/gemma-3-1b-it",
        publisher: "Helios Labs",
        version: "1.0.0-rc1",
        parameterCount: "1B + LoRA",
        quantization: "Q4_K_M",
        format: "GGUF LoRA",
        capabilities: ["Responsive CSS", "Design tokens", "Layout repair"],
        storageGb: 0.9,
        ramGb: 2.5,
        contextWindow: "4K",
        priceCents: 900,
        license: "Gemma Terms + commercial adapter license",
        availability: "Private beta",
        summary: "A local styling specialist tuned for coherent systems and responsive repair.",
    },
    {
        slug: "hermes-javascript-1b",
        name: "Hermes JavaScript",
        baseModel: "google/gemma-3-1b-it",
        publisher: "Helios Labs",
        version: "1.0.0-rc1",
        parameterCount: "1B + LoRA",
        quantization: "Q4_K_M",
        format: "GGUF LoRA",
        capabilities: ["Browser logic", "TypeScript repair", "DOM workflows"],
        storageGb: 0.9,
        ramGb: 2.5,
        contextWindow: "4K",
        priceCents: 1200,
        license: "Gemma Terms + commercial adapter license",
        availability: "Private beta",
        summary: "A compact browser-code specialist for focused patches and implementation tasks.",
    },
    {
        slug: "qwen-triage-4b",
        name: "Triage Q4",
        baseModel: "Qwen3-4B",
        publisher: "Helios Labs",
        version: "0.8.2",
        parameterCount: "4B",
        quantization: "Q4_K_M",
        format: "GGUF",
        capabilities: ["Issue triage", "Risk classification", "Duplicate analysis"],
        storageGb: 2.7,
        ramGb: 5,
        contextWindow: "32K",
        priceCents: 1800,
        license: "Apache-2.0",
        availability: "Registry preview",
        summary: "Fast local classification for repository intake and maintainer queues.",
    },
    {
        slug: "qwen-coder-7b",
        name: "Patch Coder 7B",
        baseModel: "Qwen2.5-Coder-7B",
        publisher: "Helios Labs",
        version: "0.6.4",
        parameterCount: "7B",
        quantization: "Q4_K_M",
        format: "GGUF",
        capabilities: ["Code patches", "Repository edits", "Test generation"],
        storageGb: 4.7,
        ramGb: 8,
        contextWindow: "32K",
        priceCents: 2900,
        license: "Apache-2.0",
        availability: "Registry preview",
        summary: "A local coding worker configured for bounded repository changes.",
    },
    {
        slug: "bge-semantic-scout",
        name: "Semantic Scout",
        baseModel: "BAAI/bge-small-en-v1.5",
        publisher: "Helios Labs",
        version: "1.2.0",
        parameterCount: "33M",
        quantization: "Q8_0",
        format: "GGUF",
        capabilities: ["Embeddings", "Semantic search", "Duplicate retrieval"],
        storageGb: 0.14,
        ramGb: 1,
        contextWindow: "512",
        priceCents: 0,
        license: "MIT",
        availability: "Registry preview",
        summary: "A tiny retrieval model for code search, clustering, and duplicate discovery.",
    },
];

export function getMarketplaceModel(slug: string): MarketplaceModel | undefined {
    return marketplaceModels.find((model) => model.slug === slug);
}

export function formatModelPrice(priceCents: number): string {
    return priceCents === 0 ? "Free" : `$${(priceCents / 100).toFixed(0)}`;
}
