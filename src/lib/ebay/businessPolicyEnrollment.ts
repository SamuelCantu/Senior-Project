import type { EbaySellerEnvironment } from "@/lib/ebay/sellerSetup";

const API_BASE: Record<EbaySellerEnvironment, string> = {
  PRODUCTION: "https://api.ebay.com",
  SANDBOX: "https://api.sandbox.ebay.com",
};

export type BusinessPolicyEnrollmentResult = "enabled" | "already-enabled" | "pending";

export class BusinessPolicyEnrollmentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "BusinessPolicyEnrollmentError";
  }
}

function isEnrolled(value: unknown): boolean {
  if (!value || typeof value !== "object") throw new Error("eBay returned an invalid business policy enrollment response.");
  const record = value as Record<string, unknown>;
  const programs = Array.isArray(record.programs)
    ? record.programs
    : Array.isArray(record.optedInPrograms)
      ? record.optedInPrograms
      : null;
  if (!programs) throw new Error("eBay returned an invalid business policy enrollment response.");
  return programs.some((item) => item === "SELLING_POLICY_MANAGEMENT" || Boolean(item && typeof item === "object" && (item as Record<string, unknown>).programType === "SELLING_POLICY_MANAGEMENT"));
}

async function readJson(response: Response, operation: string): Promise<unknown> {
  if (!response.ok) {
    throw new BusinessPolicyEnrollmentError(
      response.status === 401 || response.status === 403
        ? `eBay authorization failed (HTTP ${response.status}). Reconnect this eBay ${operation} account with the sell.account permission.`
        : `Could not ${operation} business policy enrollment (HTTP ${response.status}).`,
      response.status,
    );
  }
  if (response.status === 204) return {};
  try {
    return await response.json();
  } catch {
    throw new BusinessPolicyEnrollmentError(`eBay returned an invalid response while attempting to ${operation} business policy enrollment.`, response.status);
  }
}

async function checkEnrollment(fetcher: typeof fetch, headers: HeadersInit, base: string): Promise<boolean> {
  const response = await fetcher(`${base}/sell/account/v1/program/get_opted_in_programs`, {
    headers,
    cache: "no-store",
  });
  return isEnrolled(await readJson(response, "check"));
}

export async function enableBusinessPolicyEnrollment(
  environment: EbaySellerEnvironment,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<BusinessPolicyEnrollmentResult> {
  const base = API_BASE[environment];
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
  };

  const privilegesResponse = await fetcher(`${base}/sell/account/v1/privilege`, { headers, cache: "no-store" });
  const privileges = await readJson(privilegesResponse, "check seller registration") as { sellerRegistrationCompleted?: unknown };
  if (privileges.sellerRegistrationCompleted !== true) {
    throw new BusinessPolicyEnrollmentError("Complete eBay seller registration in Seller Hub before enabling Business Policies.", 409);
  }

  if (await checkEnrollment(fetcher, headers, base)) return "already-enabled";

  let optInFailure: BusinessPolicyEnrollmentError | null = null;
  try {
    const response = await fetcher(`${base}/sell/account/v1/program/opt_in`, {
      method: "POST",
      headers,
      body: JSON.stringify({ programType: "SELLING_POLICY_MANAGEMENT" }),
      cache: "no-store",
    });
    if (!response.ok) {
      optInFailure = new BusinessPolicyEnrollmentError(
        response.status === 401 || response.status === 403
          ? `eBay authorization failed (HTTP ${response.status}). Reconnect this eBay account with the sell.account permission.`
          : `eBay rejected the Business Policies enrollment request (HTTP ${response.status}).`,
        response.status,
      );
    }
  } catch (error) {
    if (error instanceof BusinessPolicyEnrollmentError) optInFailure = error;
  }

  if (optInFailure && (optInFailure.status === 401 || optInFailure.status === 403)) {
    throw optInFailure;
  }

  let enrolled: boolean;
  try {
    enrolled = await checkEnrollment(fetcher, headers, base);
  } catch {
    return "pending";
  }
  if (enrolled) return "enabled";
  if (optInFailure && optInFailure.status >= 400 && optInFailure.status < 500 && optInFailure.status !== 408 && optInFailure.status !== 429) {
    throw optInFailure;
  }
  return "pending";
}
