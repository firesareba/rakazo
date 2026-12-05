import { lookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import {
  ConnectionSetupError,
  ipVersion,
  isCloudMetadataAddress,
  isInternalHostname,
  isLinkLocalAddress,
  isLocalhostOrLoopbackIp,
  isLoopbackAddress,
  isNonPublicAddress,
  normalizeHost,
} from "@rakazo/contracts";
import type { ResolvedAddress, ResolveHostname } from "../network/network-address.js";
import { createAddressCheckedLookup } from "../network/network-address.js";
import type { RemoteUrlPolicy } from "./remote-mcp.js";

/**
 * A DNS lookup that refuses every answer a remote connector URL may not reach. The
 * deployment owner's private-endpoint escape allows private addresses, but never the
 * cloud metadata range, and never a mix of private and public answers for one host.
 */
export function createSafeLookup(
  resolve: ResolveHostname = defaultResolveHostname,
  policy: RemoteUrlPolicy = {},
): LookupFunction {
  return createAddressCheckedLookup(resolve, (addresses, hostname) =>
    assertSafeRemoteAddresses(addresses, hostname, policy),
  );
}

const defaultResolveHostname: ResolveHostname = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

export function assertSafeRemoteAddresses(
  addresses: ResolvedAddress[],
  hostname: string,
  policy: RemoteUrlPolicy,
): void {
  // Loopback stays allowed under the deployment owner's private-endpoint escape.
  if (
    (policy.allowPrivateEndpoint === true || policy.allowHttp === true) &&
    isLocalhostOrLoopbackIp(hostname.replace(/^\[|\]$/g, ""))
  ) {
    assertLoopbackAddresses(addresses);
    return;
  }
  assertAllowedAddresses(addresses, policy);
}

/** Reserved local names (localhost, .local, .internal, Docker Desktop) and non-public literals. */
export function isPrivateRemoteMcpHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return (
    isInternalHostname(normalized) ||
    (ipVersion(normalized) !== 0 && isNonPublicAddress(normalized))
  );
}

export function assertLoopbackAddresses(addresses: ResolvedAddress[]): void {
  if (addresses.length === 0 || addresses.some((entry) => !isLoopbackAddress(entry.address))) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
}

export function assertAllowedAddresses(
  addresses: ResolvedAddress[],
  policy: RemoteUrlPolicy,
): void {
  if (policy.allowPrivateEndpoint === true || policy.allowHttp === true) {
    assertUnmixedAddresses(addresses);
    return;
  }
  assertPublicAddresses(addresses);
}

/** Link-local stays blocked even with the private-endpoint setting: that range holds cloud metadata, same as private credential fetches. */
export function isAlwaysBlockedAddress(address: string): boolean {
  return isCloudMetadataAddress(address) || isLinkLocalAddress(address);
}

export function assertUnmixedAddresses(addresses: ResolvedAddress[]): void {
  if (addresses.length === 0) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
  if (addresses.some((entry) => isAlwaysBlockedAddress(entry.address))) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
  const hasPrivate = addresses.some((entry) => isNonPublicAddress(entry.address));
  const hasPublic = addresses.some((entry) => !isNonPublicAddress(entry.address));
  if (hasPrivate && hasPublic) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
}

/** Tailnet (*.ts.net) answers are private addresses too, so they need the private-endpoint escape. */
export function assertPublicAddresses(addresses: ResolvedAddress[]): void {
  if (addresses.length === 0) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
  if (
    addresses.some(
      (entry) => isCloudMetadataAddress(entry.address) || isNonPublicAddress(entry.address),
    )
  ) {
    throw new ConnectionSetupError("Connector URL resolves to a private address");
  }
}
