import { createHash } from "node:crypto";

export type OperationClaim = {
  status: "CLAIMED" | "BUSY" | "CONFLICT" | "COMPLETED" | "RECONCILE" | "RECOVERY_REQUIRED";
  cachedResult: unknown;
  leaseGeneration: number | null;
};

type RpcClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function getSellerSetupRequestHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function getSellerConnectionFingerprint(accountId: string, connectedAt: string): string {
  return createHash("sha256").update(`${accountId}\0${connectedAt}`).digest("hex");
}

export function getVerifiedSellerAccountId(verifiedSellerId: string): string {
  return createHash("sha256").update(verifiedSellerId.trim().toLowerCase()).digest("hex");
}

export async function claimSellerSetupOperation(
  client: RpcClient,
  input: {
    userId: string;
    environment: string;
    sellerAccountId: string;
    connectionFingerprint: string;
    operationKey: string;
    requestHash: string;
    leaseSeconds?: number;
  },
): Promise<OperationClaim> {
  const { data, error } = await client.rpc("claim_ebay_seller_setup_operation", {
    p_user_id: input.userId,
    p_environment: input.environment,
    p_seller_account_id: input.sellerAccountId,
    p_connection_fingerprint: input.connectionFingerprint,
    p_operation_key: input.operationKey,
    p_request_hash: input.requestHash,
    p_lease_seconds: input.leaseSeconds ?? 600,
  });
  if (error) throw new Error(`Could not claim eBay setup operation: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || typeof row !== "object") throw new Error("Could not claim eBay setup operation: database returned no claim.");
  const claim = row as { claim_status?: unknown; cached_result?: unknown; lease_generation?: unknown };
  if (!( ["CLAIMED", "BUSY", "CONFLICT", "COMPLETED", "RECONCILE", "RECOVERY_REQUIRED"] as unknown[]).includes(claim.claim_status)) {
    throw new Error("Could not claim eBay setup operation: database returned an invalid claim.");
  }
  return {
    status: claim.claim_status as OperationClaim["status"],
    cachedResult: claim.cached_result,
    leaseGeneration: typeof claim.lease_generation === "number" ? claim.lease_generation : null,
  };
}

export async function finishSellerSetupOperation(
  client: RpcClient,
  input: {
    userId: string;
    environment: string;
    sellerAccountId: string;
    connectionFingerprint: string;
    operationKey: string;
    requestHash: string;
    leaseGeneration: number;
    status: "COMPLETED" | "FAILED";
    result?: unknown;
  },
): Promise<boolean> {
  const { data, error } = await client.rpc("finish_ebay_seller_setup_operation", {
    p_user_id: input.userId,
    p_environment: input.environment,
    p_seller_account_id: input.sellerAccountId,
    p_connection_fingerprint: input.connectionFingerprint,
    p_operation_key: input.operationKey,
    p_request_hash: input.requestHash,
    p_lease_generation: input.leaseGeneration,
    p_status: input.status,
    p_result: input.status === "COMPLETED" ? input.result : {},
  });
  if (error) throw new Error(`Could not finish eBay setup operation: ${error.message}`);
  return data === true;
}
