import { NextRequest, NextResponse } from "next/server";
import { requireMarketplaceUser } from "@/lib/marketplace/auth";
import { getMarketplaceDatabase } from "@/lib/marketplace/database";
import { jsonError } from "@/lib/marketplace/request-security";
import { getStripe } from "@/lib/marketplace/stripe";

export async function GET(request: NextRequest) {
    try {
        const user = await requireMarketplaceUser(request, ["developer", "reviewer", "admin"]);
        const stripe = getStripe();
        let stripeAccountId = user.stripeAccountId;
        if (!stripeAccountId) {
            const account = await stripe.accounts.create({ type: "express", email: user.email, metadata: { heliosUserId: user.id } });
            stripeAccountId = account.id;
            const database = getMarketplaceDatabase();
            await database`UPDATE marketplace_users SET stripe_account_id = ${stripeAccountId}, updated_at = NOW() WHERE id = ${user.id}`;
        }
        const origin = process.env.NEXT_PUBLIC_APP_URL ?? request.nextUrl.origin;
        const link = await stripe.accountLinks.create({
            account: stripeAccountId,
            type: "account_onboarding",
            refresh_url: `${origin}/developer?payout=refresh`,
            return_url: `${origin}/developer?payout=complete`,
        });
        return NextResponse.redirect(link.url);
    } catch (error) {
        return jsonError(error);
    }
}
