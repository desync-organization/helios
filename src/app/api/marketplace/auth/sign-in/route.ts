import { NextRequest, NextResponse } from "next/server";
import { attachSession, findUserByEmail, verifyPassword } from "@/lib/marketplace/auth";
import { assertSameOrigin, jsonError } from "@/lib/marketplace/request-security";

export async function POST(request: NextRequest) {
    try {
        assertSameOrigin(request);
        const body = await request.json() as Record<string, unknown>;
        const email = String(body.email ?? "").trim().toLowerCase();
        const password = String(body.password ?? "");
        const account = await findUserByEmail(email);
        if (!account || !(await verifyPassword(password, account.passwordHash))) {
            return NextResponse.json({ error: "Email or password is incorrect." }, { status: 401 });
        }
        const user = { id: account.id, email: account.email, displayName: account.displayName, role: account.role };
        const response = NextResponse.json({ user });
        attachSession(response, account.id);
        return response;
    } catch (error) {
        return jsonError(error);
    }
}
