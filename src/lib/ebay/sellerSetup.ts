import { getEbayAccessToken } from "@/lib/ebay/getAccessToken";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import { getProductionEbayLocations } from "@/lib/ebay/productionLocations";

export type EbaySellerEnvironment = "PRODUCTION" | "SANDBOX";
export type EbayPolicyKind = "payment" | "fulfillment" | "return";

export type EbaySellerPolicy = {
  id: string;
  name: string;
};

export type EbaySellerSetupData = {
  locations: Array<{ merchantLocationKey: string; name: string }>;
  policies: Record<EbayPolicyKind, EbaySellerPolicy[]>;
};

const API_BASE: Record<EbaySellerEnvironment, string> = {
  PRODUCTION: "https://api.ebay.com",
  SANDBOX: "https://api.sandbox.ebay.com",
};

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
    if (!response.ok) throw new Error("Could not retrieve eBay inventory locations.");
    const data = await response.json() as {
      locations?: Array<{ merchantLocationKey?: string; merchantLocationStatus?: string; name?: string }>;
      total?: number;
    };
    total = data.total ?? 0;
    for (const location of data.locations ?? []) {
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
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  const policyEndpoint = `${API_BASE[environment]}/sell/account/v1`;
  const [locationResponse, paymentResponse, fulfillmentResponse, returnResponse] = await Promise.all([
    getLocations(accessToken, environment),
    fetch(`${policyEndpoint}/payment_policy?marketplace_id=EBAY_US`, { headers, cache: "no-store" }),
    fetch(`${policyEndpoint}/fulfillment_policy?marketplace_id=EBAY_US`, { headers, cache: "no-store" }),
    fetch(`${policyEndpoint}/return_policy?marketplace_id=EBAY_US`, { headers, cache: "no-store" }),
  ]);

  const responses = [paymentResponse, fulfillmentResponse, returnResponse];
  if (responses.some((response) => !response.ok)) {
    console.error("eBay seller policy retrieval failed:", {
      environment,
      statuses: responses.map((response) => response.status),
    });
    throw new Error("Could not retrieve eBay business policies. Confirm seller policy access and try again.");
  }
  const [paymentData, fulfillmentData, returnData] = await Promise.all(
    responses.map((response) => response.json())
  ) as [
    { paymentPolicies?: Array<{ paymentPolicyId: string; name: string }> },
    { fulfillmentPolicies?: Array<{ fulfillmentPolicyId: string; name: string }> },
    { returnPolicies?: Array<{ returnPolicyId: string; name: string }> },
  ];

  return {
    locations: locationResponse,
    policies: {
      payment: (paymentData.paymentPolicies ?? []).map(({ paymentPolicyId, name }) => ({ id: paymentPolicyId, name })),
      fulfillment: (fulfillmentData.fulfillmentPolicies ?? []).map(({ fulfillmentPolicyId, name }) => ({ id: fulfillmentPolicyId, name })),
      return: (returnData.returnPolicies ?? []).map(({ returnPolicyId, name }) => ({ id: returnPolicyId, name })),
    },
  };
}
