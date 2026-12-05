import type { BillingProvider, TransactionalEmailProvider } from "@rakazo/adapter-kit";
import {
  billingProviderFromEnv,
  createMediaGenerationProvider,
  emulatesBilling,
} from "@rakazo/adapters";
import { isLocalhostOrLoopbackIp } from "@rakazo/contracts";
import { apiEmail, emailErrorLogger } from "./email/email.js";

type DeploymentEmail = ReturnType<typeof apiEmail>;

/** Where the deployment's email and billing come from, resolved once at startup. */
export interface DeploymentServices extends DeploymentEmail {
  onEmailError: ReturnType<typeof emailErrorLogger>;
  billingProvider?: BillingProvider;
  mediaGeneration: ReturnType<typeof createMediaGenerationProvider>;
}

/**
 * Builds the email and billing providers this deployment was configured with. Both are
 * optional: a deployment with no keys configured runs with neither, and what needs one
 * reports that instead of starting.
 */
export function startDeploymentServices(
  env: Parameters<typeof apiEmail>[0],
  options: {
    override?: TransactionalEmailProvider;
    billingOverride?: BillingProvider;
    singleProcess: boolean;
  },
): DeploymentServices {
  const deployment = apiEmail(env, {
    override: options.override,
    singleProcess: options.singleProcess,
  });
  const onEmailError = emailErrorLogger("transactional email delivery failed");
  const billingProvider = billingProviderFromEnv(env, options.billingOverride);
  if (emulatesBilling(billingProvider) && !isLocalhostOrLoopbackIp(env.apiHost)) {
    throw new Error("BILLING_EMULATOR requires API_HOST to be a loopback host");
  }
  // One instance: chat runs submit videos and, in single-process mode, background polls finish them.
  const mediaGeneration = createMediaGenerationProvider();
  return { ...deployment, onEmailError, billingProvider, mediaGeneration };
}
