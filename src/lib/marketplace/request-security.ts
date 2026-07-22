export function assertSameOrigin(request: Request): void {
    const origin = request.headers.get("origin");
    if (!origin) return;
    const requestOrigin = new URL(request.url).origin;
    if (origin !== requestOrigin) throw new Error("Cross-origin mutation rejected.");
}

export function jsonError(error: unknown): Response {
    const message = error instanceof Error ? error.message : "Request failed.";
    const configurationError = error instanceof Error && error.name === "MarketplaceConfigurationError";
    const authenticationError = message === "Authentication required.";
    const authorizationError = message.includes("required role") || message.includes("Cross-origin");
    const safeMessage = configurationError || authenticationError || authorizationError
        ? message
        : "The request could not be completed.";
    const status = configurationError ? 503 : authenticationError ? 401 : authorizationError ? 403 : 400;
    return Response.json({ error: safeMessage }, { status });
}
