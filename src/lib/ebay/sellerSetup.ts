import { getEbayAccessToken } from "@/lib/ebay/getAccessToken";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import { getProductionEbayLocations, ProductionEbayLocationError } from "@/lib/ebay/productionLocations";

export type EbaySellerEnvironment = "PRODUCTION" | "SANDBOX";
export type EbayPolicyKind = "payment" | "fulfillment" | "return";

export type EbaySellerPolicy = {
  id: string;
  name: string;
};

export type EbaySellerSetupData = {
  locations: Array<{ merchantLocationKey: string; name: string }>;
  policies: Record<EbayPolicyKind, EbaySellerPolicy[]>;
  readiness: {
    scopes: { account: boolean; inventory: boolean };
    sellerRegistrationCompleted: boolean | null;
    sellingPolicyManagement: boolean | null;
    errors: Partial<Record<"privileges" | "programs" | "locations" | EbayPolicyKind, EbaySellerApiError>>;
    missingPolicies: EbayPolicyKind[];
  };
};

export type EbaySellerApiError = {
  category: "authorization" | "api";
  status: number;
  message: string;
  errorCodes: number[];
  details: Array<{ errorId?: number; domain?: string; message?: string; longMessage?: string }>;
};

export class EbaySellerSetupError extends Error {
  constructor(message: string, readonly category: EbaySellerApiError["category"], readonly status: number, readonly errorCodes: number[] = [], readonly details: EbaySellerApiError["details"] = []) {
    super(message);
    this.name = "EbaySellerSetupError";
  }

}

function sanitizedErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(access_token|refresh_token|client_secret|password)=([^&\s]+)/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 1000);
}

const API_BASE: Record<EbaySellerEnvironment, string> = {
  PRODUCTION: "https://api.ebay.com",
  SANDBOX: "https://api.sandbox.ebay.com",
};

async function readEbayError(response: Response, fallback: string): Promise<EbaySellerSetupError> {
  const text = await response.text();
  let message = fallback;
  const errorCodes: number[] = [];
  const details: EbaySellerApiError["details"] = [];
  if (text) {
    try {
      const body: unknown = JSON.parse(text);
      if (body && typeof body === "object" && "errors" in body && Array.isArray(body.errors)) {
        for (const item of body.errors) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const detail = {
            ...(typeof record.errorId === "number" ? { errorId: record.errorId } : {}),
            ...(sanitizedErrorText(record.domain) ? { domain: sanitizedErrorText(record.domain) } : {}),
            ...(sanitizedErrorText(record.message) ? { message: sanitizedErrorText(record.message) } : {}),
            ...(sanitizedErrorText(record.longMessage) ? { longMessage: sanitizedErrorText(record.longMessage) } : {}),
          };
          details.push(detail);
          if (detail.errorId !== undefined) errorCodes.push(detail.errorId);
          if (message === fallback && detail.message) {
            message = detail.message;
          }
        }
      }
    } catch {
      // Keep the safe, operation-specific message for non-JSON error bodies.
    }
  }
  const category = response.status === 401 || response.status === 403 ? "authorization" : "api";
  return new EbaySellerSetupError(message, category, response.status, errorCodes, details);
}

async function checkedJson<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) throw await readEbayError(response, fallback);
  return response.json() as Promise<T>;
}

function errorDetails(error: unknown): EbaySellerApiError {
  if (error instanceof EbaySellerSetupError) {
    return { category: error.category, status: error.status, message: error.message, errorCodes: error.errorCodes, details: error.details };
  }
  if (error instanceof ProductionEbayLocationError) {
    return { category: error.status === 401 || error.status === 403 ? "authorization" : "api", status: error.status, message: error.message, errorCodes: error.errorCodes, details: error.details };
  }
  return { category: "api", status: 0, message: "Could not reach the eBay API. Try again.", errorCodes: [], details: [] };
}

function hasProgram(programs: unknown): boolean {
  if (!programs || typeof programs !== "object") return false;
  const items = "programs" in programs && Array.isArray(programs.programs)
    ? programs.programs
    : "optedInPrograms" in programs && Array.isArray(programs.optedInPrograms)
      ? programs.optedInPrograms
      : [];
  return items.some((item: unknown) => {
    if (typeof item === "string") return item === "SELLING_POLICY_MANAGEMENT";
    return Boolean(item && typeof item === "object" && "programType" in item && item.programType === "SELLING_POLICY_MANAGEMENT");
  });
}

async function getLocations(accessToken: string, environment: EbaySellerEnvironment) {
  if (environment === "PRODUCTION") return getProductionEbayLocations(accessToken);

  const locations: Array<{ merchantLocationKey: string; name: string }> = [];
  let offset = 0;
  let total = 0;
  do {
    const response = await fetch(
      `${API_BASE.SANDBOX}/sell/inventory/v1/location?limit=100&offset=${offset}`,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, cache: "no-store" }
    );
    if (!response.ok) throw await readEbayError(response, "Could not retrieve eBay inventory locations.");
    const data = await response.json() as {
      locations?: Array<{ merchantLocationKey?: string; merchantLocationStatus?: string; name?: string }>;
      total?: number;
    };
    total = data.total ?? 0;
    if (!Array.isArray(data.locations)) {
      throw new EbaySellerSetupError("eBay returned an unexpected inventory location response.", "api", response.status);
    }
    for (const location of data.locations ?? []) {
      if (!location || typeof location !== "object" || typeof location.merchantLocationStatus !== "string" || (location.merchantLocationStatus === "ENABLED" && (typeof location.merchantLocationKey !== "string" || !location.merchantLocationKey)) || (location.name !== undefined && typeof location.name !== "string")) {
        throw new EbaySellerSetupError("eBay returned an invalid inventory location entry.", "api", response.status);
      }
      if (location.merchantLocationStatus === "ENABLED" && location.merchantLocationKey) {
        locations.push({ merchantLocationKey: location.merchantLocationKey, name: location.name ?? location.merchantLocationKey });
      }
    }
    offset += data.locations?.length ?? 0;
    if (!data.locations?.length) break;
  } while (offset < total);
  return locations;
}

export async function getEbaySellerSetupData(
  userId: string,
  environment: EbaySellerEnvironment,
  existingAccessToken?: string
): Promise<EbaySellerSetupData> {
  const accessToken = existingAccessToken ?? (environment === "PRODUCTION"
    ? await getProductionEbayAccessToken(userId)
    : await getEbayAccessToken(userId));
  const scopes = { account: false, inventory: false };
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  const policyEndpoint = `${API_BASE[environment]}/sell/account/v1`;
  const readiness: EbaySellerSetupData["readiness"] = {
    scopes,
    sellerRegistrationCompleted: null,
    sellingPolicyManagement: null,
    errors: {},
    missingPolicies: [],
  };
  const locations: EbaySellerSetupData["locations"] = [];

  const statusHeaders = { ...headers, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" };
  const [privilegesResult, programsResult, locationsResult] = await Promise.allSettled([
    fetch(`${policyEndpoint}/privilege`, { headers: statusHeaders, cache: "no-store" }),
    fetch(`${policyEndpoint}/program/get_opted_in_programs`, { headers: statusHeaders, cache: "no-store" }),
    getLocations(accessToken, environment),
  ]);

  if (privilegesResult.status === "fulfilled") {
    try {
      const privileges = await checkedJson<{ sellerRegistrationCompleted?: boolean }>(privilegesResult.value, "Could not verify eBay seller registration.");
      readiness.sellerRegistrationCompleted = privileges.sellerRegistrationCompleted ?? null;
      scopes.account = privilegesResult.value.ok;
    } catch (error) {
      readiness.errors.privileges = errorDetails(error);
    }
  } else readiness.errors.privileges = errorDetails(privilegesResult.reason);

  if (programsResult.status === "fulfilled") {
    try {
      readiness.sellingPolicyManagement = hasProgram(await checkedJson<unknown>(programsResult.value, "Could not check Selling Policy Management enrollment."));
      scopes.account = scopes.account || programsResult.value.ok;
    } catch (error) {
      readiness.errors.programs = errorDetails(error);
    }
  } else readiness.errors.programs = errorDetails(programsResult.reason);

  if (locationsResult.status === "fulfilled") {
    locations.push(...locationsResult.value);
    scopes.inventory = true;
  }
  else readiness.errors.locations = errorDetails(locationsResult.reason);

  const policyKinds = ["payment", "fulfillment", "return"] as const;
  const policyResponses = await Promise.allSettled(policyKinds.map((kind) =>
    fetch(`${policyEndpoint}/${kind}_policy?marketplace_id=EBAY_US`, { headers: statusHeaders, cache: "no-store" })
  ));
  const policyData: Partial<Record<EbayPolicyKind, unknown>> = {};
  for (const [index, kind] of policyKinds.entries()) {
    const result = policyResponses[index];
    if (result.status === "rejected") {
      readiness.errors[kind] = errorDetails(result.reason);
      continue;
    }
    try {
      policyData[kind] = await checkedJson<unknown>(result.value, `Could not retrieve eBay ${kind} policies.`);
      scopes.account = scopes.account || result.value.ok;
      const property = kind === "fulfillment" ? "fulfillmentPolicies" : kind === "payment" ? "paymentPolicies" : "returnPolicies";
      const entries = policyEntries(policyData[kind], property);
      if (!entries) {
        readiness.errors[kind] = { category: "api", status: result.value.status, message: `eBay returned an unexpected ${kind} policy response.`, errorCodes: [], details: [] };
      } else if (entries.some((entry) => !isPolicyEntry(entry, idFieldFor(kind)))) {
        readiness.errors[kind] = { category: "api", status: result.value.status, message: `eBay returned an invalid ${kind} policy entry.`, errorCodes: [], details: [] };
      } else if (entries.length === 0) readiness.missingPolicies.push(kind);
    } catch (error) {
      readiness.errors[kind] = errorDetails(error);
    }
  }

  function policyEntries(value: unknown, property: string): unknown[] | undefined {
    if (!value || typeof value !== "object" || !(property in value)) return undefined;
    const entries = (value as Record<string, unknown>)[property];
    return Array.isArray(entries) ? entries : undefined;
  }

  function idFieldFor(kind: EbayPolicyKind): string {
    return kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
  }

  function isPolicyEntry(entry: unknown, idField: string): boolean {
    if (!entry || typeof entry !== "object" || !(idField in entry)) return false;
    const record = entry as Record<string, unknown>;
    return typeof record[idField] === "string" && record[idField] !== "" && (record.name === undefined || typeof record.name === "string");
  }

  function policyList(kind: EbayPolicyKind, property: string, idField: string): EbaySellerPolicy[] {
    return (policyEntries(policyData[kind], property) ?? []).flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      const id = record[idField];
      return typeof id === "string" ? [{ id, name: typeof record.name === "string" ? record.name : id }] : [];
    });
  }

  return {
    locations,
    policies: {
      payment: policyList("payment", "paymentPolicies", "paymentPolicyId"),
      fulfillment: policyList("fulfillment", "fulfillmentPolicies", "fulfillmentPolicyId"),
      return: policyList("return", "returnPolicies", "returnPolicyId"),
    },
    readiness,
  };
}
