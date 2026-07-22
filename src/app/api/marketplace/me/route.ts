import { NextRequest, NextResponse } from "next/server";
import { requireMarketplaceUser } from "@/lib/marketplace/auth";
import { jsonError } from "@/lib/marketplace/request-security";

export async function GET(request: NextRequest) {
    try {
        const user = await requireMarketplaceUser(request);
        return NextResponse.json({ user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role } });
    } catch (error) {
        const response = jsonError(error);
        return new NextResponse(response.body, { status: error instanceof Error && error.message === "Authentication required." ? 401 : response.status, headers: response.headers });
    }
}
