import type { BillingProvider } from "@rakazo/adapter-kit";
import {
  StripeBillingProvider,
  stripeBillingConfigFromEnv,
} from "../providers/billing/stripe/stripe-billing.js";
import { BillingEmulator } from "./billing-emulator.js";

/**
 * The billing provider this deployment was configured with: a hosted account's own payment
 * processor when its keys are set, the local emulator when the deployment asked for one, or
 * none at all. Each deployment runs exactly one, chosen here so callers name no provider.
 */
export function billingProviderFromEnv(
  env: {
    stripeSecretKey?: string;
    stripeWebhookSecret?: string;
    stripePriceId?: string;
    billingEmulator?: boolean;
  },
  override?: BillingProvider,
): BillingProvider | undefined {
  if (override) return override;
  const hosted = stripeBillingConfigFromEnv(env);
  if (hosted) return new StripeBillingProvider(hosted);
  return env.billingEmulator ? new BillingEmulator({ modelCredits: true }) : undefined;
}

/** True when the deployment's billing is the local emulator, which may not leave loopback. */
export function emulatesBilling(provider: BillingProvider | undefined): boolean {
  return provider instanceof BillingEmulator;
}
