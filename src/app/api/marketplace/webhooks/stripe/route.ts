import { NextRequest, NextResponse } from "next/server";
import { getMarketplaceDatabase, MarketplaceConfigurationError } from "@/lib/marketplace/database";
import { getStripe } from "@/lib/marketplace/stripe";

export async function POST(request: NextRequest) {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) throw new MarketplaceConfigurationError("Stripe webhook verification is not configured.");
    const signature = request.headers.get("stripe-signature");
    if (!signature) return NextResponse.json({ error: "Missing signature." }, { status: 400 });

    let event;
    try {
        event = getStripe().webhooks.constructEvent(await request.text(), signature, webhookSecret);
    } catch {
        return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
    }

    if (event.type === "checkout.session.completed") {
        const session = event.data.object;
        const userId = session.metadata?.userId;
        const modelSlug = session.metadata?.modelSlug;
        if (!userId || !modelSlug || session.payment_status !== "paid") {
            return NextResponse.json({ error: "Incomplete checkout metadata." }, { status: 400 });
        }
        const database = getMarketplaceDatabase();
        await database.transaction([
            database`
                UPDATE marketplace_checkout_sessions
                SET status = 'paid', updated_at = NOW()
                WHERE stripe_session_id = ${session.id}
            `,
            database`
                INSERT INTO marketplace_entitlements (user_id, model_slug, source, external_reference, status)
                VALUES (${userId}, ${modelSlug}, 'stripe', ${session.id}, 'active')
                ON CONFLICT (user_id, model_slug)
                DO UPDATE SET status = 'active', external_reference = EXCLUDED.external_reference, updated_at = NOW()
            `,
        ]);
    }

    return NextResponse.json({ received: true });
}
