import { createHash } from "node:crypto";
import type { EbayPolicyKind, EbaySellerEnvironment } from "@/lib/ebay/sellerSetup";

const MARKETPLACE = "EBAY_US";
const CATEGORY = "ALL_EXCLUDING_MOTORS_VEHICLES";
const API_BASE: Record<EbaySellerEnvironment, string> = {
  PRODUCTION: "https://api.ebay.com",
  SANDBOX: "https://api.sandbox.ebay.com",
};

export type SellerSetupPlan = {
  environment: EbaySellerEnvironment;
  operationKey: string;
  consent: true;
  selected: Partial<Record<EbayPolicyKind | "merchantLocationKey", string>>;
  create: {
    fulfillment?: { name: string; serviceCode: string; freeShipping: boolean; shippingCost?: string; handlingDays: number };
    payment?: { name: string; immediatePay: boolean };
    returns?: { name: string; accepted: boolean; returnDays: 30 | 60; payer?: "BUYER" | "SELLER" };
    location?: { name: string; postalCode?: string; city?: string; stateOrProvince?: string; country: "US" };
  };
};

export type SellerSetupMutationResult = {
  selected: Partial<Record<EbayPolicyKind | "merchantLocationKey", string>>;
  created: string[];
  operationKey: string;
};

export type EbayDomesticShippingService = {
  carrierCode: string;
  serviceCode: string;
  description: string;
};

export class EbaySellerSetupMutationError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "EbaySellerSetupMutationError";
    this.status = status;
  }
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)<\\/${tag}>`, "i").exec(xml);
  return match?.[1]?.trim();
}

export async function getDomesticShippingServices(
  token: string,
  environment: EbaySellerEnvironment,
  fetcher: typeof fetch = fetch,
): Promise<EbayDomesticShippingService[]> {
  const response = await fetcher(`${API_BASE[environment]}/ws/api.dll`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-EBAY-API-CALL-NAME": "GeteBayDetails",
      "X-EBAY-API-SITEID": "0",
      "X-EBAY-API-COMPATIBILITY-LEVEL": "1429",
      "Content-Type": "text/xml",
      Accept: "text/xml",
    },
    body: '<?xml version="1.0" encoding="utf-8"?><GeteBayDetailsRequest xmlns="urn:ebay:apis:eBLBaseComponents"><DetailName>ShippingServiceDetails</DetailName></GeteBayDetailsRequest>',
    cache: "no-store",
  });
  const xml = await response.text();
  if (!response.ok) throw new Error(`Could not retrieve eBay shipping services (HTTP ${response.status}).`);
  if (/<Ack>Failure<\/Ack>/i.test(xml) || /<Errors(?:\s|>)/i.test(xml)) throw new Error("eBay could not provide supported domestic shipping services.");

  const services: EbayDomesticShippingService[] = [];
  const blocks = xml.match(/<ShippingServiceDetails(?:\s[^>]*)?>[\s\S]*?<\/ShippingServiceDetails>/gi) ?? [];
  for (const block of blocks) {
    if (xmlValue(block, "ValidForSellingFlow")?.toLowerCase() !== "true") continue;
    if (xmlValue(block, "InternationalService")?.toLowerCase() === "true") continue;
    const costTypes = [...block.matchAll(/<ServiceType(?:\s[^>]*)?>([^<]*)<\/ServiceType>/gi)].map((match) => match[1].trim().toLowerCase());
    if (!costTypes.includes("flat")) continue;
    const carrierCode = xmlValue(block, "ShippingCarrier");
    const serviceCode = xmlValue(block, "ShippingService");
    if (!carrierCode || !serviceCode) continue;
    services.push({ carrierCode, serviceCode, description: xmlValue(block, "Description") ?? serviceCode });
  }
  return services;
}

export function validateSellerSetupPlan(value: unknown): SellerSetupPlan {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid setup plan.");
  const plan = value as Partial<SellerSetupPlan>;
  if ((plan.environment !== "PRODUCTION" && plan.environment !== "SANDBOX") || plan.consent !== true) throw new Error("Select an eBay environment and explicitly authorize the reviewed changes.");
  if (typeof plan.operationKey !== "string" || !/^[a-zA-Z0-9-]{12,64}$/.test(plan.operationKey)) throw new Error("Invalid setup operation key.");
  if (!plan.selected || typeof plan.selected !== "object" || !plan.create || typeof plan.create !== "object") throw new Error("Choose or define each required seller configuration.");
  const selected = plan.selected;
  const create = plan.create;
  for (const key of Object.keys(selected)) {
    if (!["fulfillment", "payment", "return", "merchantLocationKey"].includes(key) || typeof selected[key as keyof typeof selected] !== "string") throw new Error("Invalid existing configuration selection.");
  }
  if (Object.entries(create).some(([key, config]) => !["fulfillment", "payment", "returns", "location"].includes(key) || config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config)))) throw new Error("Invalid new seller configuration.");
  const policyName = (name: string | undefined) => typeof name === "string" && name.trim().length >= 3 && name.trim().length <= 60;
  if (create.fulfillment && (!policyName(create.fulfillment.name) || !/^[A-Za-z0-9_-]{2,50}$/.test(create.fulfillment.serviceCode) || typeof create.fulfillment.freeShipping !== "boolean" || !Number.isInteger(create.fulfillment.handlingDays) || create.fulfillment.handlingDays < 0 || create.fulfillment.handlingDays > 30 || (!create.fulfillment.freeShipping && (!/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(create.fulfillment.shippingCost ?? "") || Number(create.fulfillment.shippingCost) <= 0)))) throw new Error("Enter valid domestic shipping details.");
  if (create.payment && (!policyName(create.payment.name) || typeof create.payment.immediatePay !== "boolean")) throw new Error("Enter valid payment preferences.");
  if (create.returns && (!policyName(create.returns.name) || typeof create.returns.accepted !== "boolean" || ![30, 60].includes(create.returns.returnDays) || (create.returns.accepted && create.returns.payer !== "BUYER" && create.returns.payer !== "SELLER"))) throw new Error("Enter valid return preferences.");
  if (create.location) {
    const postal = typeof create.location.postalCode === "string" && /^[0-9A-Z -]{3,12}$/i.test(create.location.postalCode.trim());
    const cityState = typeof create.location.city === "string" && create.location.city.trim().length > 0 && typeof create.location.stateOrProvince === "string" && create.location.stateOrProvince.trim().length > 0;
    if (!policyName(create.location.name) || create.location.country !== "US" || (!postal && !cityState)) throw new Error("Provide a location name and a US postal code or city and state.");
  }
  if (!selected.fulfillment && !create.fulfillment || !selected.payment && !create.payment || !selected.return && !create.returns || !selected.merchantLocationKey && !create.location) throw new Error("Choose an existing configuration or create one for each required setting.");
  if ((create.fulfillment && selected.fulfillment) || (create.payment && selected.payment) || (create.returns && selected.return) || (create.location && selected.merchantLocationKey)) throw new Error("Each seller setup item must use either its existing configuration or create a new one, not both.");
  return plan as SellerSetupPlan;
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableValue(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function apiJson<T>(fetcher: typeof fetch, token: string, url: string, method = "GET", body?: unknown, marketplace = true): Promise<T> {
  const response = await fetcher(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(marketplace ? { "X-EBAY-C-MARKETPLACE-ID": MARKETPLACE } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  if (!response.ok) {
    const status = response.status;
    throw new EbaySellerSetupMutationError(status === 401 || status === 403 ? `eBay denied this setup request (HTTP ${status}); reconnect eBay to grant the required scopes.` : `eBay setup request failed (HTTP ${status}).`, status);
  }
  if (response.status === 204) return {} as T;
  return await response.json() as T;
}

type PolicyEntry = Record<string, unknown> & { fulfillmentPolicyId?: string; paymentPolicyId?: string; returnPolicyId?: string; name?: string };
type PolicyList = { fulfillmentPolicies?: PolicyEntry[]; paymentPolicies?: PolicyEntry[]; returnPolicies?: PolicyEntry[] };
type PolicyCreateConfig = NonNullable<SellerSetupPlan["create"]["fulfillment"]>
  | NonNullable<SellerSetupPlan["create"]["payment"]>
  | NonNullable<SellerSetupPlan["create"]["returns"]>;

function policyList(data: PolicyList, kind: EbayPolicyKind) {
  return kind === "fulfillment" ? data.fulfillmentPolicies ?? [] : kind === "payment" ? data.paymentPolicies ?? [] : data.returnPolicies ?? [];
}

function policyMatches(entry: PolicyEntry, kind: EbayPolicyKind, config: PolicyCreateConfig, name: string, expectedCarrier?: string): boolean {
  if (entry.name !== name || entry.marketplaceId !== MARKETPLACE) return false;
  const categories = entry.categoryTypes;
  if (!Array.isArray(categories) || !categories.some((category) => category && typeof category === "object" && "name" in category && category.name === CATEGORY)) return false;
  if (kind === "fulfillment" && "serviceCode" in config) {
    const details = config;
    const handlingTime = entry.handlingTime as { value?: number; unit?: string } | undefined;
    const options = entry.shippingOptions;
    if (!Array.isArray(options)) return false;
    const domestic = options.find((option) => option && typeof option === "object" && "optionType" in option && option.optionType === "DOMESTIC") as { costType?: string; shippingServices?: unknown[] } | undefined;
    const service = domestic?.shippingServices?.[0] as { shippingCarrierCode?: string; shippingServiceCode?: string; freeShipping?: boolean; buyerResponsibleForShipping?: boolean; shippingCost?: { value?: string; currency?: string } } | undefined;
    return domestic?.costType === "FLAT_RATE"
      && handlingTime?.value === details.handlingDays
      && handlingTime.unit === "DAY"
      && (!expectedCarrier || service?.shippingCarrierCode === expectedCarrier)
      && service?.shippingServiceCode === details.serviceCode
      && service.freeShipping === details.freeShipping
      && service.buyerResponsibleForShipping === !details.freeShipping
      && (details.freeShipping || (service.shippingCost?.value === details.shippingCost && service.shippingCost?.currency === "USD"));
  }
  if (kind === "payment" && "immediatePay" in config) {
    return entry.immediatePay === config.immediatePay;
  }
  if (kind === "return" && "accepted" in config) {
    const details = config;
    const period = entry.returnPeriod as { value?: number; unit?: string } | undefined;
    return entry.returnsAccepted === details.accepted
      && (!details.accepted || period?.value === details.returnDays && period.unit === "DAY" && entry.returnShippingCostPayer === details.payer && entry.refundMethod === "MONEY_BACK");
  }
  return false;
}

export async function runSellerSetupMutation(
  planInput: unknown,
  token: string,
  fetcher: typeof fetch = fetch,
  options: { reconcileOnly?: boolean } = {},
): Promise<SellerSetupMutationResult> {
  const plan = validateSellerSetupPlan(planInput);
  const api = `${API_BASE[plan.environment]}/sell/account/v1`;
  const suffix = createHash("sha256")
    .update(stableValue({ environment: plan.environment, selected: plan.selected, create: plan.create }))
    .digest("hex")
    .slice(0, 12);
  const result: SellerSetupMutationResult = { selected: { ...plan.selected }, created: [], operationKey: plan.operationKey };

  const shippingServices = plan.create.fulfillment
    ? await getDomesticShippingServices(token, plan.environment, fetcher)
    : [];

  const privileges = await apiJson<{ sellerRegistrationCompleted?: boolean }>(fetcher, token, `${api}/privilege`);
  if (privileges.sellerRegistrationCompleted !== true) throw new Error("Complete eBay seller registration in Seller Hub before configuring policies.");
  const enrollment = await apiJson<{ programs?: Array<{ programType?: string }> }>(fetcher, token, `${api}/program/get_opted_in_programs`);
  const optedIn = enrollment.programs?.some((program) => program.programType === "SELLING_POLICY_MANAGEMENT") ?? false;
  if (!optedIn) throw new Error(options.reconcileOnly
    ? "Recovery is required: Business Policies enrollment is not active, so the uncertain prior operation cannot be reconciled safely."
    : "Enable Business Policies before creating seller configurations.");

  for (const kind of ["fulfillment", "payment", "return"] as const) {
    const existingId = plan.selected[kind];
    const path = `${api}/${kind}_policy?marketplace_id=${MARKETPLACE}`;
    const list = await apiJson<PolicyList>(fetcher, token, path);
    const entries = policyList(list, kind);
    const idField = kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
    if (existingId) {
      if (!entries.some((entry) => entry[idField] === existingId)) throw new Error(`Selected ${kind} policy is no longer available; refresh and select it again.`);
      continue;
    }
    if ((kind === "fulfillment" && !plan.create.fulfillment) || (kind === "payment" && !plan.create.payment) || (kind === "return" && !plan.create.returns)) {
      if (!existingId) result.selected[kind] = "";
      continue;
    }
    const config = kind === "fulfillment" ? plan.create.fulfillment : kind === "payment" ? plan.create.payment : plan.create.returns;
    if (!config) continue;
    const name = `${config.name.trim().slice(0, 46)}-${suffix}`;
    const recovered = entries.find((entry) => entry.name === name);
    const shippingConfig = kind === "fulfillment" && "serviceCode" in config ? config : undefined;
    const expectedService = shippingConfig ? shippingServices.find((service) => service.serviceCode === shippingConfig.serviceCode) : undefined;
    if (shippingConfig && !expectedService) throw new Error("The selected shipping service is not a supported domestic flat-rate service. Refresh the available services and choose another.");
    if (recovered && !policyMatches(recovered, kind, config, name, expectedService?.carrierCode)) {
      throw new Error(`A policy named ${name} already exists with different settings. No existing policy was changed; review it in eBay before continuing.`);
    }
    let id = recovered?.[idField];
    if (options.reconcileOnly && !id) throw new Error(`Recovery is required: eBay does not currently expose the uncertain ${kind} policy. Do not retry creation automatically; contact support or verify the policy in eBay Seller Hub.`);
    if (!id) {
      let payload: Record<string, unknown>;
      if (kind === "fulfillment") {
        const service = config as NonNullable<typeof plan.create.fulfillment>;
        const serviceDetails = shippingServices.find((candidate) => candidate.serviceCode === service.serviceCode);
        if (!serviceDetails) throw new Error("The selected shipping service is not a supported domestic flat-rate service. Refresh the available services and choose another.");
        const shippingService: Record<string, unknown> = { shippingCarrierCode: serviceDetails.carrierCode, shippingServiceCode: serviceDetails.serviceCode, freeShipping: service.freeShipping, buyerResponsibleForShipping: !service.freeShipping };
        if (!service.freeShipping) shippingService.shippingCost = { value: service.shippingCost, currency: "USD" };
        payload = { name, marketplaceId: MARKETPLACE, categoryTypes: [{ name: CATEGORY, default: false }], handlingTime: { value: service.handlingDays, unit: "DAY" }, shippingOptions: [{ optionType: "DOMESTIC", costType: "FLAT_RATE", shippingServices: [shippingService] }] };
      } else if (kind === "payment") {
        const payment = config as NonNullable<typeof plan.create.payment>;
        payload = { name, marketplaceId: MARKETPLACE, categoryTypes: [{ name: CATEGORY, default: false }], immediatePay: payment.immediatePay };
      } else {
        const returns = config as NonNullable<typeof plan.create.returns>;
        payload = { name, marketplaceId: MARKETPLACE, categoryTypes: [{ name: CATEGORY, default: false }], returnsAccepted: returns.accepted, ...(returns.accepted ? { returnPeriod: { value: returns.returnDays, unit: "DAY" }, returnShippingCostPayer: returns.payer, refundMethod: "MONEY_BACK" } : {}) };
      }
      let createError: unknown;
      try {
        await apiJson<Record<string, unknown>>(fetcher, token, `${api}/${kind}_policy`, "POST", payload);
      } catch (error) {
        createError = error;
      }
      const reconciled = await apiJson<PolicyList>(fetcher, token, path);
      const matching = policyList(reconciled, kind).find((entry) => entry.name === name);
      if (matching && !policyMatches(matching, kind, config, name, expectedService?.carrierCode)) {
        throw new Error(`eBay returned a policy named ${name} whose contents do not match the reviewed settings. No existing policy was changed.`);
      }
      id = matching?.[idField];
      if (!id && createError) throw createError;
    }
    const verify = await apiJson<PolicyList>(fetcher, token, path);
    const verifiedPolicy = policyList(verify, kind).find((entry) => entry[idField] === id);
    if (verifiedPolicy && !policyMatches(verifiedPolicy, kind, config, name, expectedService?.carrierCode)) throw new Error(`The ${kind} policy returned by eBay could not be verified against the reviewed settings.`);
    if (!verifiedPolicy) id = undefined;
    if (typeof id !== "string" || !id) throw new Error(`eBay may have accepted the ${kind} policy, but its ID could not be verified. Refresh the policy list before retrying.`);
    result.selected[kind] = id;
    if (!recovered) result.created.push(kind);
  }

  if (plan.selected.merchantLocationKey) {
    result.selected.merchantLocationKey = plan.selected.merchantLocationKey;
  } else if (plan.create.location) {
    const key = `ln-${suffix}`;
    const locationUrl = `${API_BASE[plan.environment]}/sell/inventory/v1/location/${encodeURIComponent(key)}`;
    const locationHeaders = { Authorization: `Bearer ${token}`, Accept: "application/json", "X-EBAY-C-MARKETPLACE-ID": MARKETPLACE };
    const existing = await fetcher(locationUrl, { headers: locationHeaders, cache: "no-store" });
    const loc = plan.create.location;
    const address: { country: "US"; postalCode?: string; city?: string; stateOrProvince?: string } = loc.postalCode
      ? { country: loc.country, postalCode: loc.postalCode.trim() }
      : { country: loc.country, city: loc.city?.trim(), stateOrProvince: loc.stateOrProvince?.trim() };
    const matchesLocation = async (response: Response): Promise<boolean> => {
      if (!response.ok) return false;
      const stored = await response.json() as {
        name?: string;
        locationTypes?: string[];
        merchantLocationStatus?: string;
        address?: { country?: string; postalCode?: string; city?: string; stateOrProvince?: string };
      };
      return stored.name === loc.name.trim()
        && stored.locationTypes?.includes("WAREHOUSE") === true
        && stored.merchantLocationStatus === "ENABLED"
        && stored.address?.country === address.country
        && (address.postalCode ? stored.address.postalCode === address.postalCode : stored.address.city === address.city && stored.address.stateOrProvince === address.stateOrProvince);
    };
    if (existing.status === 404) {
      if (options.reconcileOnly) throw new Error("Recovery is required: eBay does not expose the uncertain inventory location. Do not retry creation automatically; verify the location in eBay Seller Hub.");
      const response = await fetcher(locationUrl, { method: "PUT", headers: { ...locationHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ location: { name: loc.name.trim(), locationTypes: ["WAREHOUSE"], address }, merchantLocationStatus: "ENABLED" }), cache: "no-store" });
      if (!response.ok && response.status !== 409) {
        const reconciled = await fetcher(locationUrl, { headers: locationHeaders, cache: "no-store" });
        if (!await matchesLocation(reconciled)) throw new Error(`eBay inventory location creation failed or is ambiguous (HTTP ${response.status}). Refresh locations before retrying.`);
      }
    } else if (!existing.ok && existing.status !== 404) {
      throw new Error(`Could not check for an existing retry-safe inventory location (HTTP ${existing.status}).`);
    } else if (!await matchesLocation(existing)) {
      throw new Error("The retry-safe inventory location key is already used by a different location. No existing location was overwritten.");
    }
    const verifiedLocation = await fetcher(locationUrl, { headers: locationHeaders, cache: "no-store" });
    if (!await matchesLocation(verifiedLocation)) throw new Error("eBay location creation may have succeeded, but the location could not be verified. Refresh locations before retrying.");
    result.selected.merchantLocationKey = key;
    if (!existing.ok) result.created.push("location");
  }

  return result;
}
