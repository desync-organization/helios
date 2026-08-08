import { NextRequest, NextResponse } from "next/server";
import { clearSession } from "@/lib/marketplace/auth";
import { assertSameOrigin } from "@/lib/marketplace/request-security";

export async function POST(request: NextRequest) {
    assertSameOrigin(request);
    const response = NextResponse.json({ signedOut: true });
    clearSession(response);
    return response;
}
