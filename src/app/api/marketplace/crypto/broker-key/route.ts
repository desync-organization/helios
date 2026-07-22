import { NextResponse } from "next/server";

export async function GET() {
    const encodedKey = process.env.MODEL_BROKER_PUBLIC_JWK_BASE64;
    if (!encodedKey) return NextResponse.json({ error: "The model key broker is not configured." }, { status: 503 });
    try {
        const publicKey = JSON.parse(Buffer.from(encodedKey, "base64").toString("utf8")) as JsonWebKey;
        if (publicKey.kty !== "RSA" || publicKey.alg !== "RSA-OAEP-256") throw new Error("Invalid key type.");
        return NextResponse.json({ publicKey, algorithm: "RSA-OAEP-4096-SHA256" }, {
            headers: { "Cache-Control": "public, max-age=300, stale-while-revalidate=3600" },
        });
    } catch {
        return NextResponse.json({ error: "The broker public key is invalid." }, { status: 500 });
    }
}
