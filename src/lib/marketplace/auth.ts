import {
    createHmac,
    randomBytes,
    scrypt as scryptCallback,
    timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import type { NextRequest, NextResponse } from "next/server";
import { getMarketplaceDatabase, MarketplaceConfigurationError } from "./database";

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = "helios_marketplace_session";
const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7;

export type MarketplaceRole = "buyer" | "developer" | "reviewer" | "admin";

export type MarketplaceUser = {
    id: string;
    email: string;
    displayName: string;
    role: MarketplaceRole;
    stripeAccountId: string | null;
};

type SessionPayload = { userId: string; expiresAt: number };

function sessionSecret(): string {
    const secret = process.env.AUTH_SECRET;
    if (!secret || secret.length < 32) throw new MarketplaceConfigurationError("AUTH_SECRET must contain at least 32 characters.");
    return secret;
}

function encode(value: string | Buffer): string {
    return Buffer.from(value).toString("base64url");
}

function sign(encodedPayload: string): string {
    return createHmac("sha256", sessionSecret()).update(encodedPayload).digest("base64url");
}

function serializeSession(payload: SessionPayload): string {
    const encodedPayload = encode(JSON.stringify(payload));
    return `${encodedPayload}.${sign(encodedPayload)}`;
}

function parseSession(value: string | undefined): SessionPayload | null {
    if (!value) return null;
    const [encodedPayload, suppliedSignature] = value.split(".");
    if (!encodedPayload || !suppliedSignature) return null;
    const expectedSignature = sign(encodedPayload);
    const supplied = Buffer.from(suppliedSignature);
    const expected = Buffer.from(expectedSignature);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    try {
        const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as SessionPayload;
        if (!payload.userId || payload.expiresAt <= Date.now()) return null;
        return payload;
    } catch {
        return null;
    }
}

function mapUser(row: Record<string, unknown>): MarketplaceUser {
    return {
        id: String(row.id),
        email: String(row.email),
        displayName: String(row.display_name),
        role: String(row.role) as MarketplaceRole,
        stripeAccountId: row.stripe_account_id ? String(row.stripe_account_id) : null,
    };
}

export async function hashPassword(password: string): Promise<string> {
    if (password.length < 12 || password.length > 256) throw new Error("Password must be between 12 and 256 characters.");
    const salt = randomBytes(16);
    const derived = await scrypt(password, salt, 64) as Buffer;
    return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
    const [algorithm, saltValue, hashValue] = encoded.split("$");
    if (algorithm !== "scrypt" || !saltValue || !hashValue) return false;
    const expected = Buffer.from(hashValue, "base64url");
    const supplied = await scrypt(password, Buffer.from(saltValue, "base64url"), expected.length) as Buffer;
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function attachSession(response: NextResponse, userId: string): void {
    response.cookies.set(SESSION_COOKIE, serializeSession({
        userId,
        expiresAt: Date.now() + SESSION_DURATION_SECONDS * 1000,
    }), {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        maxAge: SESSION_DURATION_SECONDS,
        path: "/",
    });
}

export function clearSession(response: NextResponse): void {
    response.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "strict", maxAge: 0, path: "/" });
}

export async function requireMarketplaceUser(
    request: NextRequest,
    roles?: MarketplaceRole[],
): Promise<MarketplaceUser> {
    const session = parseSession(request.cookies.get(SESSION_COOKIE)?.value);
    if (!session) throw new Error("Authentication required.");
    const database = getMarketplaceDatabase();
    const rows = await database`
        SELECT id, email, display_name, role, stripe_account_id
        FROM marketplace_users
        WHERE id = ${session.userId} AND disabled_at IS NULL
        LIMIT 1
    ` as Record<string, unknown>[];
    if (!rows[0]) throw new Error("Authentication required.");
    const user = mapUser(rows[0]);
    if (roles && !roles.includes(user.role)) throw new Error("This account does not have the required role.");
    return user;
}

export async function findUserByEmail(email: string): Promise<(MarketplaceUser & { passwordHash: string }) | null> {
    const database = getMarketplaceDatabase();
    const rows = await database`
        SELECT id, email, display_name, role, stripe_account_id, password_hash
        FROM marketplace_users
        WHERE email = ${email.toLowerCase()} AND disabled_at IS NULL
        LIMIT 1
    ` as Record<string, unknown>[];
    if (!rows[0]) return null;
    return { ...mapUser(rows[0]), passwordHash: String(rows[0].password_hash) };
}

export function resolveSignupRole(invite: unknown): MarketplaceRole {
    const expectedInvite = process.env.DEVELOPER_INVITE_CODE;
    if (!expectedInvite || typeof invite !== "string") return "buyer";
    const supplied = Buffer.from(invite);
    const expected = Buffer.from(expectedInvite);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? "developer" : "buyer";
}
