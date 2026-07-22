import Stripe from "stripe";
import { MarketplaceConfigurationError } from "./database";

let stripe: Stripe | null = null;

export function getStripe(): Stripe {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw new MarketplaceConfigurationError("Stripe is not configured.");
    if (!stripe) stripe = new Stripe(secretKey, { typescript: true });
    return stripe;
}
