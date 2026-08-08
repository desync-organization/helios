import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextRequest, NextResponse } from "next/server";
import { requireMarketplaceUser } from "@/lib/marketplace/auth";
import { getMarketplaceDatabase } from "@/lib/marketplace/database";
import { validateModelUploadPayload } from "@/lib/marketplace/model-policy";
import { jsonError } from "@/lib/marketplace/request-security";

type TokenPayload = { userId: string; submission: ReturnType<typeof validateModelUploadPayload> };

export async function POST(request: NextRequest) {
    try {
        const body = await request.json() as HandleUploadBody;
        const response = await handleUpload({
            body,
            request,
            onBeforeGenerateToken: async (pathname, clientPayload, multipart) => {
                const user = await requireMarketplaceUser(request, ["developer", "reviewer", "admin"]);
                if (!multipart) throw new Error("Model artifacts require multipart upload.");
                if (!/^quarantine\/[a-z0-9._-]+\.hels$/i.test(pathname)) throw new Error("Invalid quarantine pathname.");
                if (!clientPayload || clientPayload.length > 16_000) throw new Error("Invalid upload payload.");
                const submission = validateModelUploadPayload(JSON.parse(clientPayload));
                return {
                    allowedContentTypes: ["application/octet-stream"],
                    maximumSizeInBytes: 5_000_000_000_000,
                    addRandomSuffix: true,
                    allowOverwrite: false,
                    cacheControlMaxAge: 31_536_000,
                    tokenPayload: JSON.stringify({ userId: user.id, submission } satisfies TokenPayload),
                };
            },
            onUploadCompleted: async ({ blob, tokenPayload }) => {
                if (!tokenPayload) throw new Error("Missing verified callback payload.");
                const payload = JSON.parse(tokenPayload) as TokenPayload;
                const submission = validateModelUploadPayload(payload.submission);
                const database = getMarketplaceDatabase();
                await database`
                    INSERT INTO marketplace_submissions (
                        archive_id, developer_id, name, base_model, version, format, license_evidence,
                        storage_gb, ram_gb, price_cents, blob_pathname, blob_url,
                        content_key_envelope, status
                    ) VALUES (
                        ${submission.archiveId}, ${payload.userId}, ${submission.metadata.name},
                        ${submission.metadata.baseModel}, ${submission.metadata.version}, ${submission.metadata.format},
                        ${submission.metadata.license}, ${submission.metadata.storageGb}, ${submission.metadata.ramGb},
                        ${submission.metadata.priceCents}, ${blob.pathname}, ${blob.url},
                        ${submission.contentKeyEnvelope}, 'quarantined'
                    )
                    ON CONFLICT (archive_id) DO NOTHING
                `;
            },
        });
        return NextResponse.json(response);
    } catch (error) {
        return jsonError(error);
    }
}
