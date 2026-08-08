import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

let sql: NeonQueryFunction<false, false> | null = null;

export class MarketplaceConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "MarketplaceConfigurationError";
    }
}

export function getMarketplaceDatabase(): NeonQueryFunction<false, false> {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new MarketplaceConfigurationError("Marketplace persistence is not configured.");
    if (!sql) sql = neon(databaseUrl);
    return sql;
}
