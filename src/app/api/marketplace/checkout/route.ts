import { NextRequest, NextResponse } from "next/server";
import { requireMarketplaceUser } from "@/lib/marketplace/auth";
import { formatModelPrice, getMarketplaceModel } from "@/lib/marketplace/catalog";
import { getMarketplaceDatabase } from "@/lib/marketplace/database";
import { assertSameOrigin, jsonError } from "@/lib/marketplace/request-security";
import { getStripe } from "@/lib/marketplace/stripe";

export async function POST(request: NextRequest) {
    try {
        assertSameOrigin(request);
        const user = await requireMarketplaceUser(request);
        const body = await request.json() as { modelSlug?: unknown };
        const model = getMarketplaceModel(String(body.modelSlug ?? ""));
        if (!model) return NextResponse.json({ error: "Model not found." }, { status: 404 });
        const database = getMarketplaceDatabase();

        if (model.priceCents === 0) {
            await database`
                INSERT INTO marketplace_entitlements (user_id, model_slug, source, status)
                VALUES (${user.id}, ${model.slug}, 'free', 'active')
                ON CONFLICT (user_id, model_slug) DO UPDATE SET status = 'active', updated_at = NOW()
            `;
            return NextResponse.json({ entitled: true, label: formatModelPrice(model.priceCents) });
        }

        const stripe = getStripe();
        const origin = process.env.NEXT_PUBLIC_APP_URL ?? request.nextUrl.origin;
        const session = await stripe.checkout.sessions.create({
            mode: "payment",
            customer_email: user.email,
            client_reference_id: user.id,
            line_items: [{
                quantity: 1,
                price_data: {
                    currency: "usd",
                    unit_amount: model.priceCents,
                    product_data: { name: model.name, description: model.summary },
                },
            }],
            metadata: { userId: user.id, modelSlug: model.slug },
            success_url: `${origin}/account?checkout=success`,
            cancel_url: `${origin}/?checkout=cancelled`,
        });
        await database`
            INSERT INTO marketplace_checkout_sessions (stripe_session_id, user_id, model_slug, amount_cents, status)
            VALUES (${session.id}, ${user.id}, ${model.slug}, ${model.priceCents}, 'open')
            ON CONFLICT (stripe_session_id) DO NOTHING
        `;
        return NextResponse.json({ url: session.url });
    } catch (error) {
        return jsonError(error);
    }
}
