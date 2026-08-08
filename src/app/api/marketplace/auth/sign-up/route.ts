import { NextRequest, NextResponse } from "next/server";
import { attachSession, hashPassword, resolveSignupRole } from "@/lib/marketplace/auth";
import { getMarketplaceDatabase } from "@/lib/marketplace/database";
import { assertSameOrigin, jsonError } from "@/lib/marketplace/request-security";

export async function POST(request: NextRequest) {
    try {
        assertSameOrigin(request);
        const body = await request.json() as Record<string, unknown>;
        const displayName = String(body.displayName ?? "").trim();
        const email = String(body.email ?? "").trim().toLowerCase();
        const password = String(body.password ?? "");
        if (displayName.length < 2 || displayName.length > 80) throw new Error("Display name is invalid.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error("Email is invalid.");
        const passwordHash = await hashPassword(password);
        const role = resolveSignupRole(body.developerInvite);
        const database = getMarketplaceDatabase();
        const rows = await database`
            INSERT INTO marketplace_users (email, display_name, password_hash, role)
            VALUES (${email}, ${displayName}, ${passwordHash}, ${role})
            RETURNING id, email, display_name, role
        ` as Record<string, unknown>[];
        const row = rows[0];
        const user = { id: String(row.id), email: String(row.email), displayName: String(row.display_name), role: String(row.role) };
        const response = NextResponse.json({ user }, { status: 201 });
        attachSession(response, user.id);
        return response;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "23505") {
            return NextResponse.json({ error: "An account already exists for this email." }, { status: 409 });
        }
        return jsonError(error);
    }
}
