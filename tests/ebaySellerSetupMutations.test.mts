import assert from "node:assert/strict";
import test from "node:test";
import { getDomesticShippingServices, runSellerSetupMutation } from "../src/lib/ebay/sellerSetupMutations.ts";
import { getEbaySellerSetupData } from "../src/lib/ebay/sellerSetup.ts";
import { enableBusinessPolicyEnrollment } from "../src/lib/ebay/businessPolicyEnrollment.ts";
import { isProductionSellerSetupAllowed } from "../src/lib/ebay/sellerSetupAuthorization.ts";
import {
  claimSellerSetupOperation,
  finishSellerSetupOperation,
  getSellerConnectionFingerprint,
  getVerifiedSellerAccountId,
  getSellerSetupRequestHash,
} from "../src/lib/ebay/sellerSetupOperationTracking.ts";

const operationKey = "wizard-operation-1234";

function plan(overrides: Record<string, unknown> = {}) {
  return {
    environment: "SANDBOX",
    operationKey,
    consent: true,
    selected: {},
    create: {
      fulfillment: { name: "Shipping", serviceCode: "USPSPriority", freeShipping: true, handlingDays: 1 },
      payment: { name: "Payment", immediatePay: true },
      returns: { name: "Returns", accepted: true, returnDays: 30, payer: "BUYER" },
      location: { name: "Warehouse", postalCode: "90210", city: "", stateOrProvince: "", country: "US" },
    },
    ...overrides,
  };
}

const suffix = getSellerSetupRequestHash({ environment: "SANDBOX", selected: {}, create: plan().create }).slice(0, 12);

test("Production mutation authorization is disabled by default and requires an allowlisted authenticated user", () => {
  const userId = "123e4567-e89b-42d3-a456-426614174000";
  assert.equal(isProductionSellerSetupAllowed(userId, {}), false);
  assert.equal(isProductionSellerSetupAllowed(userId, {
    EBAY_SELLER_SETUP_PRODUCTION_MUTATIONS_ENABLED: "true",
    EBAY_SELLER_SETUP_PRODUCTION_USER_IDS: "123e4567-e89b-42d3-a456-426614174001",
  }), false);
  assert.equal(isProductionSellerSetupAllowed(userId, {
    EBAY_SELLER_SETUP_PRODUCTION_MUTATIONS_ENABLED: "false",
    EBAY_SELLER_SETUP_PRODUCTION_USER_IDS: userId,
  }), false);
  assert.equal(isProductionSellerSetupAllowed(userId, {
    EBAY_SELLER_SETUP_PRODUCTION_MUTATIONS_ENABLED: "true",
    EBAY_SELLER_SETUP_PRODUCTION_USER_IDS: ` ${userId.toUpperCase()} , 123e4567-e89b-42d3-a456-426614174001 `,
  }), true);
  assert.equal(isProductionSellerSetupAllowed("not-a-user-id", {
    EBAY_SELLER_SETUP_PRODUCTION_MUTATIONS_ENABLED: "true",
    EBAY_SELLER_SETUP_PRODUCTION_USER_IDS: "not-a-user-id",
  }), false);
});

test("enrolls a registered seller and verifies enrollment after opt-in", async () => {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  let enrollmentChecks = 0;
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? init.body : "";
    calls.push({ url, method, body });
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer production-token");
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    if (url.endsWith("/program/get_opted_in_programs")) {
      enrollmentChecks += 1;
      return Response.json({ programs: enrollmentChecks > 1 ? [{ programType: "SELLING_POLICY_MANAGEMENT" }] : [] });
    }
    if (url.endsWith("/program/opt_in")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  assert.equal(await enableBusinessPolicyEnrollment("PRODUCTION", "production-token", fetcher), "enabled");
  assert.equal(calls[2].method, "POST");
  assert.equal(calls[2].body, JSON.stringify({ programType: "SELLING_POLICY_MANAGEMENT" }));
  assert(calls.every(({ url }) => url.startsWith("https://api.ebay.com/")));
});

test("does not submit opt-in for an already enrolled seller", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer sandbox-token");
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: ["SELLING_POLICY_MANAGEMENT"] });
    throw new Error(`Unexpected request: ${url}`);
  };
  assert.equal(await enableBusinessPolicyEnrollment("SANDBOX", "sandbox-token", fetcher), "already-enabled");
  assert(calls.every((url) => url.startsWith("https://api.sandbox.ebay.com/")));
});

test("blocks enrollment when seller registration is incomplete", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    return Response.json({ sellerRegistrationCompleted: false });
  };
  await assert.rejects(enableBusinessPolicyEnrollment("SANDBOX", "token", fetcher), /Complete eBay seller registration/);
  assert.equal(calls.length, 1);
});

test("reports authorization failures and does not continue with enrollment", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    return new Response("{}", { status: 403 });
  };
  await assert.rejects(enableBusinessPolicyEnrollment("PRODUCTION", "token", fetcher), /authorization failed \(HTTP 403\)/);
  assert.equal(calls.some((url) => url.endsWith("/program/opt_in")), false);
});

test("returns pending when eBay does not confirm enrollment after opt-in", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [] });
    if (url.endsWith("/program/opt_in")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${url}`);
  };
  assert.equal(await enableBusinessPolicyEnrollment("SANDBOX", "token", fetcher), "pending");
  assert.equal(calls.filter((url) => url.endsWith("/program/opt_in")).length, 1);
});

test("loads Production seller lists with the supplied user token and maps valid response entries", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; authorization: string | null }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
    if (url.includes("/sell/inventory/v1/location")) return Response.json({ total: 1, locations: [{ merchantLocationKey: "home", name: "Home", merchantLocationStatus: "ENABLED" }] });
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [{ programType: "SELLING_POLICY_MANAGEMENT" }] });
    const kind = url.includes("fulfillment_policy?") ? "fulfillment" : url.includes("payment_policy?") ? "payment" : "return";
    const collection = kind === "fulfillment" ? "fulfillmentPolicies" : kind === "payment" ? "paymentPolicies" : "returnPolicies";
    const id = kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
    return Response.json({ [collection]: [{ [id]: `${kind}-id`, name: `${kind} policy` }] });
  }) as typeof fetch;
  try {
    const setup = await getEbaySellerSetupData("user-id", "PRODUCTION", "user-production-token");
    assert.deepEqual(setup.locations, [{ merchantLocationKey: "home", name: "Home" }]);
    assert.deepEqual(setup.policies, {
      payment: [{ id: "payment-id", name: "payment policy" }],
      fulfillment: [{ id: "fulfillment-id", name: "fulfillment policy" }],
      return: [{ id: "return-id", name: "return policy" }],
    });
    assert(calls.every(({ url, authorization }) => url.startsWith("https://api.ebay.com/") && authorization === "Bearer user-production-token"));
    assert(calls.filter(({ url }) => url.includes("_policy?" )).every(({ url }) => url.includes("marketplace_id=EBAY_US")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports a failed policy retrieval separately from a genuinely empty policy list", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/sell/inventory/v1/location")) return Response.json({ total: 0, locations: [] });
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: true });
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [] });
    if (url.includes("payment_policy?")) return new Response(JSON.stringify({ errors: [
      { errorId: 2403, domain: "API_ACCOUNT", message: "Invalid user", longMessage: "Seller is not eligible for this operation." },
      { errorId: 20403, domain: "API_ACCOUNT", message: "Additional diagnostic", longMessage: "Example secondary detail." },
    ] }), { status: 403 });
    if (url.includes("fulfillment_policy?")) return Response.json({ fulfillmentPolicies: [] });
    return Response.json({ returnPolicies: [] });
  }) as typeof fetch;
  try {
    const setup = await getEbaySellerSetupData("user-id", "PRODUCTION", "user-token");
    assert.equal(setup.readiness.errors.payment?.status, 403);
    assert.deepEqual(setup.readiness.errors.payment?.errorCodes, [2403, 20403]);
    assert.deepEqual(setup.readiness.errors.payment?.details, [
      { errorId: 2403, domain: "API_ACCOUNT", message: "Invalid user", longMessage: "Seller is not eligible for this operation." },
      { errorId: 20403, domain: "API_ACCOUNT", message: "Additional diagnostic", longMessage: "Example secondary detail." },
    ]);
    assert.deepEqual(setup.readiness.missingPolicies, ["fulfillment", "return"]);
    assert.deepEqual(setup.policies.payment, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function shippingServices() {
  return {
    shippingServices: [
      { description: "USPS Priority Mail", shippingService: "USPSPriority", shippingCarrier: "USPS", validForSellingFlow: true, internationalService: false, shippingCostTypes: ["FLAT_RATE"] },
      { description: "International Priority", shippingService: "USPSPriorityMailInternational", shippingCarrier: "USPS", validForSellingFlow: true, internationalService: true, shippingCostTypes: ["FLAT_RATE"] },
      { description: "Calculated service", shippingService: "USPSParcel", shippingCarrier: "USPS", validForSellingFlow: true, internationalService: false, shippingCostTypes: ["CALCULATED"] },
      { description: "Not valid for listings", shippingService: "LegacyService", shippingCarrier: "USPS", validForSellingFlow: false, internationalService: false, shippingCostTypes: ["FLAT_RATE"] },
    ],
  };
}

function mockFetch(options: { registration?: boolean; denied?: boolean; existingPolicies?: Record<string, string>; ambiguousFulfillment?: boolean; ambiguousFulfillmentName?: string } = {}) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const policies = { ...(options.existingPolicies ?? {}) };
  let location: Record<string, unknown> | null = null;
  let fulfillmentCreateFailed = false;
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? init.body : "";
    calls.push({ url, method, body });
    if (url.includes("/sell/metadata/v1/shipping/marketplace/EBAY_US/get_shipping_services")) return Response.json(shippingServices());
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: options.registration !== false });
    if (options.denied && url.endsWith("/program/get_opted_in_programs")) return new Response("{}", { status: 403 });
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [{ programType: "SELLING_POLICY_MANAGEMENT" }] });
    if (url.endsWith("/program/opt_in")) return Response.json({});
    if (url.includes("/sell/account/v1/") && url.includes("_policy?")) {
      const kind = url.includes("fulfillment_policy?") ? "fulfillment" : url.includes("payment_policy?") ? "payment" : "return";
      const idKey = kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
      const collection = kind === "fulfillment" ? "fulfillmentPolicies" : kind === "payment" ? "paymentPolicies" : "returnPolicies";
      const entries: Array<Record<string, unknown>> = [];
      const existingId = policies[kind];
      if (existingId) {
        const isNew = existingId.startsWith("new-") || existingId.startsWith("reconciled-");
        const request = plan();
        const suffix = getSellerSetupRequestHash({ environment: request.environment, selected: request.selected, create: request.create }).slice(0, 12);
        const name = kind === "fulfillment" && options.ambiguousFulfillment && options.ambiguousFulfillmentName
          ? options.ambiguousFulfillmentName
          : isNew ? `${kind === "fulfillment" ? "Shipping" : kind === "payment" ? "Payment" : "Returns"}-${suffix}` : "Existing";
        const base = { [idKey]: existingId, name, marketplaceId: "EBAY_US", categoryTypes: [{ name: "ALL_EXCLUDING_MOTORS_VEHICLES", default: false }] };
        if (kind === "fulfillment" && isNew) entries.push({ ...base, handlingTime: { value: 1, unit: "DAY" }, shippingOptions: [{ optionType: "DOMESTIC", costType: "FLAT_RATE", shippingServices: [{ shippingCarrierCode: "USPS", shippingServiceCode: "USPSPriority", freeShipping: true, buyerResponsibleForShipping: false }] }] });
        else if (kind === "payment" && isNew) entries.push({ ...base, immediatePay: true });
        else if (kind === "return" && isNew) entries.push({ ...base, returnsAccepted: true, returnPeriod: { value: 30, unit: "DAY" }, returnShippingCostPayer: "BUYER", refundMethod: "MONEY_BACK" });
        else entries.push(base);
      }

      test("retrieves Metadata API shipping services and keeps only valid domestic flat-rate services", async () => {
        const calls: Array<{ url: string; authorization: string | null; accept: string | null }> = [];
        const services = await getDomesticShippingServices("metadata-token", "PRODUCTION", async (input, init) => {
          calls.push({ url: String(input), authorization: new Headers(init?.headers).get("Authorization"), accept: new Headers(init?.headers).get("Accept") });
          return Response.json(shippingServices());
        });
        assert.deepEqual(services, [{ carrierCode: "USPS", serviceCode: "USPSPriority", description: "USPS Priority Mail" }]);
        assert.deepEqual(calls, [{
          url: "https://api.ebay.com/sell/metadata/v1/shipping/marketplace/EBAY_US/get_shipping_services",
          authorization: "Bearer metadata-token",
          accept: "application/json",
        }]);
      });

      test("surfaces HTTP status and eBay code for shipping metadata failures", async () => {
        await assert.rejects(
          getDomesticShippingServices("token", "SANDBOX", async () => new Response(JSON.stringify({ errors: [{ errorId: 46001 }] }), { status: 400 })),
          /HTTP 400; eBay error code 46001/,
        );
      });

      test("rejects unexpected successful shipping metadata response shapes", async () => {
        await assert.rejects(getDomesticShippingServices("token", "SANDBOX", async () => Response.json({ services: [] })), /unexpected shipping-services response/);
      });
      return Response.json({ [collection]: entries });
    }
    if (url.includes("/sell/account/v1/") && url.endsWith("_policy") && method === "POST") {
      const kind = url.endsWith("fulfillment_policy") ? "fulfillment" : url.endsWith("payment_policy") ? "payment" : "return";
      if (kind === "fulfillment" && options.ambiguousFulfillment && !fulfillmentCreateFailed) {
        fulfillmentCreateFailed = true;
        policies[kind] = "reconciled-fulfillment";
        return new Response("", { status: 503 });
      }
      policies[kind] = `new-${kind}`;
      const idKey = kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
      return Response.json({ [idKey]: policies[kind] });
    }
    if (url.includes("/sell/inventory/v1/location/")) {
      if (method === "PUT") {
        location = { name: "Warehouse", locationTypes: ["WAREHOUSE"], merchantLocationStatus: "ENABLED", address: { country: "US", postalCode: "90210" } };
        return new Response(null, { status: 204 });
      }
      if (!location) return new Response(null, { status: 404 });
      return Response.json(location);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  return { fetcher, calls };
}

test("creates missing policies and a warehouse location using authenticated Sandbox requests", async () => {
  const { fetcher, calls } = mockFetch();
  const result = await runSellerSetupMutation(plan(), "sandbox-access-token", fetcher);
  assert.deepEqual(result.created, ["fulfillment", "payment", "return", "location"]);
  assert.deepEqual(result.selected, { fulfillment: "new-fulfillment", payment: "new-payment", return: "new-return", merchantLocationKey: `ln-${suffix}` });
  assert(calls.every((call) => call.url.includes("api.sandbox.ebay.com")));
  assert(calls.some((call) => call.body.includes('"WAREHOUSE"')));
});

test("stops before mutations when seller registration is incomplete", async () => {
  const { fetcher, calls } = mockFetch({ registration: false });
  await assert.rejects(runSellerSetupMutation(plan(), "token", fetcher), /Complete eBay seller registration/);
  assert.equal(calls.filter((call) => call.method === "POST" && call.url.includes("_policy")).length, 0);
  assert.equal(calls.filter((call) => call.method === "PUT").length, 0);
});

test("blocks policy and location creation when Business Policies are not enrolled", async () => {
  const { fetcher, calls } = mockFetch();
  const notEnrolled: typeof fetch = async (input, init = {}) => {
    if (String(input).endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [] });
    return fetcher(input, init);
  };
  await assert.rejects(runSellerSetupMutation(plan(), "token", notEnrolled), /Enable Business Policies/);
  assert.equal(calls.some((call) => call.method === "POST" && call.url.includes("_policy")), false);
});

test("does not mutate eBay when required API permission is denied", async () => {
  const { fetcher, calls } = mockFetch({ denied: true });
  await assert.rejects(runSellerSetupMutation(plan(), "token", fetcher), /denied this setup request/);
  assert.equal(calls.filter((call) => (call.method === "POST" && call.url.includes("/sell/account/v1/")) || (call.method === "PUT" && call.url.includes("/sell/inventory/v1/location/"))).length, 0);
});

test("reuses all selected existing policies and location without creating duplicates", async () => {
  const selected = { fulfillment: "f-1", payment: "p-1", return: "r-1", merchantLocationKey: "loc-1" };
  const { fetcher, calls } = mockFetch({ existingPolicies: { fulfillment: "f-1", payment: "p-1", return: "r-1" } });
  const result = await runSellerSetupMutation(plan({ selected, create: {} }), "token", fetcher);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.selected, selected);
  assert.equal(calls.filter((call) => call.method === "POST" || call.method === "PUT").length, 0);
});

test("reconciles an ambiguous policy create response and safely reuses it on retry", async () => {
  const request = plan({
    selected: { payment: "p-existing", return: "r-existing", merchantLocationKey: "loc-existing" },
    create: { fulfillment: plan().create.fulfillment },
  });

  const requestSuffix = getSellerSetupRequestHash({ environment: request.environment, selected: request.selected, create: request.create }).slice(0, 12);
  const mocks = mockFetch({ ambiguousFulfillment: true, ambiguousFulfillmentName: `Shipping-${requestSuffix}`, existingPolicies: { payment: "p-existing", return: "r-existing" } });
  const first = await runSellerSetupMutation(request, "token", mocks.fetcher);
  assert.equal(first.selected.fulfillment, "reconciled-fulfillment");
  assert.deepEqual(first.created, ["fulfillment"]);
  const second = await runSellerSetupMutation(request, "token", mocks.fetcher);
  assert.equal(second.selected.fulfillment, "reconciled-fulfillment");
  assert.equal(mocks.calls.filter((call) => call.method === "POST" && call.url.endsWith("fulfillment_policy")).length, 1);
});

test("rejects an existing deterministic-name policy whose contents do not match", async () => {
  const request = plan({ selected: { payment: "existing-payment", return: "existing-return", merchantLocationKey: "existing-location" }, create: { fulfillment: plan().create.fulfillment } });
  const requestSuffix = getSellerSetupRequestHash({ environment: request.environment, selected: request.selected, create: request.create }).slice(0, 12);
  const mocks = mockFetch({ ambiguousFulfillment: true, ambiguousFulfillmentName: `Shipping-${requestSuffix}`, existingPolicies: { payment: "existing-payment", return: "existing-return" } });
  const mismatched: typeof fetch = async (input, init = {}) => {
    if (String(input).includes("fulfillment_policy?") && mocks.calls.some((call) => call.method === "POST" && call.url.endsWith("fulfillment_policy"))) {
      return Response.json({ fulfillmentPolicies: [{ fulfillmentPolicyId: "bad", name: `Shipping-${requestSuffix}`, marketplaceId: "EBAY_US", categoryTypes: [{ name: "ALL_EXCLUDING_MOTORS_VEHICLES" }], handlingTime: { value: 30, unit: "DAY" }, shippingOptions: [] }] });
    }
    return mocks.fetcher(input, init);
  };
  await assert.rejects(runSellerSetupMutation(request, "token", mismatched), /contents do not match|could not be verified/);
});

function mockOperationRpc() {
  const operations = new Map<string, { user: string; environment: string; seller: string; status: string; expires: number; generation: number; result: unknown; requestHash: string; connectionFingerprint: string }>();
  const locks = new Map<string, { user: string; key: string; expires: number; generation: number; connectionFingerprint: string }>();
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const user = String(args.p_user_id);
    const environment = String(args.p_environment);
    const seller = String(args.p_seller_account_id);
    const connectionFingerprint = String(args.p_connection_fingerprint);
    const key = String(args.p_operation_key);
    const requestHash = String(args.p_request_hash);
    const leaseKey = `${environment}:${seller}`;
    const opKey = `${user}:${environment}:${key}`;
    const now = Date.now();
    if (name === "claim_ebay_seller_setup_operation") {
      let operation = operations.get(opKey);
      if (operation && operation.requestHash !== requestHash) return { data: [{ claim_status: "CONFLICT" }], error: null };
      if (operation && operation.seller !== seller) return { data: [{ claim_status: "CONFLICT" }], error: null };
      if (!operation) {
        const priorEntry = [...operations.entries()].find(([, value]) => value.user === user && value.environment === environment && value.seller === seller && value.requestHash === requestHash && ["IN_PROGRESS", "FAILED"].includes(value.status));
        if (priorEntry) {
          operations.delete(priorEntry[0]);
          operation = priorEntry[1];
          operations.set(opKey, operation);
        }
      }
      if (operation?.status === "COMPLETED") return { data: [{ claim_status: "COMPLETED", cached_result: operation.result, lease_generation: operation.generation }], error: null };
      const lock = locks.get(leaseKey);
      if (lock && lock.expires > now && lock.key !== key) return { data: [{ claim_status: "BUSY" }], error: null };
      if (!operation && [...operations.values()].some((value) => value.environment === environment && value.seller === seller && value.status !== "COMPLETED")) return { data: [{ claim_status: "RECOVERY_REQUIRED" }], error: null };
      const generation = Math.max(operation?.generation ?? 0, lock?.generation ?? 0) + 1;
      if (operation && ["IN_PROGRESS", "FAILED"].includes(operation.status)) {
        operation.status = "IN_PROGRESS";
        operation.connectionFingerprint = connectionFingerprint;
        operation.expires = now + Number(args.p_lease_seconds) * 1000;
        operation.generation = generation;
        locks.set(leaseKey, { user, key, expires: operation.expires, generation, connectionFingerprint });
        return { data: [{ claim_status: "RECONCILE", lease_generation: generation }], error: null };
      }
      operation = { user, environment, seller, status: "IN_PROGRESS", expires: now + Number(args.p_lease_seconds) * 1000, generation, result: {}, requestHash, connectionFingerprint };
      operations.set(opKey, operation);
      locks.set(leaseKey, { user, key, expires: operation.expires, generation, connectionFingerprint });
      return { data: [{ claim_status: "CLAIMED", lease_generation: generation }], error: null };
    }
    if (JSON.stringify(args.p_result).match(/access.?token|refresh.?token|credential|authorization/i)) {
      return { data: null, error: { message: "Result contains a credential field." } };
    }
    const operation = operations.get(opKey);
    const lock = locks.get(leaseKey);
    if (!operation || !lock || lock.user !== user || operation.requestHash !== requestHash || operation.connectionFingerprint !== connectionFingerprint || operation.generation !== args.p_lease_generation || lock.key !== key || lock.generation !== args.p_lease_generation || lock.expires <= now) {
      return { data: false, error: null };
    }
    operation.status = String(args.p_status);
    operation.result = args.p_result;
    locks.delete(leaseKey);
    return { data: true, error: null };
  };
  return {
    rpc,
    expireAll() {
      for (const operation of operations.values()) operation.expires = 0;
      for (const lock of locks.values()) lock.expires = 0;
    },
  };
}

test("serializes different operation keys for the same seller and environment", async () => {
  const client = mockOperationRpc();
  const common = { userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64), requestHash: "a".repeat(64) };
  const [first, second] = await Promise.all([
    claimSellerSetupOperation(client, { ...common, operationKey: "operation-key-0001" }),
    claimSellerSetupOperation(client, { ...common, operationKey: "operation-key-0002" }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), ["BUSY", "CLAIMED"].sort());
});

test("serializes the same eBay seller across different ListNexus users", async () => {
  const client = mockOperationRpc();
  const sharedSeller = "c".repeat(64);
  const [first, second] = await Promise.all([
    claimSellerSetupOperation(client, { userId: "user-1", environment: "SANDBOX", sellerAccountId: sharedSeller, connectionFingerprint: "b".repeat(64), operationKey: "cross-user-operation-1", requestHash: "1".repeat(64) }),
    claimSellerSetupOperation(client, { userId: "user-2", environment: "SANDBOX", sellerAccountId: sharedSeller, connectionFingerprint: "d".repeat(64), operationKey: "cross-user-operation-2", requestHash: "2".repeat(64) }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), ["BUSY", "CLAIMED"].sort());
  const winner = first.status === "CLAIMED" ? first : second;
  const winnerUser = first.status === "CLAIMED" ? "user-1" : "user-2";
  const winnerConnection = first.status === "CLAIMED" ? "b".repeat(64) : "d".repeat(64);
  const winnerKey = first.status === "CLAIMED" ? "cross-user-operation-1" : "cross-user-operation-2";
  const winnerHash = first.status === "CLAIMED" ? "1".repeat(64) : "2".repeat(64);
  assert.equal(await finishSellerSetupOperation(client, {
    userId: winnerUser, environment: "SANDBOX", sellerAccountId: sharedSeller,
    connectionFingerprint: winnerConnection, operationKey: winnerKey, requestHash: winnerHash,
    leaseGeneration: winner.leaseGeneration!, status: "COMPLETED", result: { selected: {} },
  }), true);
  const otherUser = winnerUser === "user-1" ? "user-2" : "user-1";
  const otherConnection = otherUser === "user-1" ? "b".repeat(64) : "d".repeat(64);
  const afterCompletion = await claimSellerSetupOperation(client, {
    userId: otherUser, environment: "SANDBOX", sellerAccountId: sharedSeller,
    connectionFingerprint: otherConnection, operationKey: "cross-user-operation-3", requestHash: "1".repeat(64),
  });
  assert.equal(afterCompletion.status, "CLAIMED", "another user must not receive the first user's cached result");
});

test("expired claims get a new generation and cannot finalize over the newer claim", async () => {
  const client = mockOperationRpc();
  const claim = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-expire", requestHash: "b".repeat(64),
  });
  assert.equal(claim.status, "CLAIMED");
  assert.equal(claim.leaseGeneration, 1);
  client.expireAll();
  const replacement = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-expire", requestHash: "b".repeat(64),
  });
  assert.equal(replacement.status, "RECONCILE");
  assert.equal(replacement.leaseGeneration, 2);
  const staleFinish = await finishSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-expire", requestHash: "b".repeat(64), leaseGeneration: claim.leaseGeneration!,
    status: "COMPLETED", result: { selected: { payment: "stale-result" } },
  });
  assert.equal(staleFinish, false);
});

test("seller connection changes invalidate operation result identity", async () => {
  const client = mockOperationRpc();
  const args = {
    userId: "user-1", environment: "SANDBOX", operationKey: "operation-key-account",
    requestHash: getSellerSetupRequestHash({ environment: "SANDBOX", selected: {}, create: { payment: { name: "Pay" } } }),
  };
  const seller = getVerifiedSellerAccountId("verified-seller-a");
  const oldConnection = getSellerConnectionFingerprint("account-row", "2026-01-01T00:00:00.000Z");
  const newConnection = getSellerConnectionFingerprint("account-row", "2026-02-01T00:00:00.000Z");
  assert.notEqual(oldConnection, newConnection);
  assert.equal(
    getSellerSetupRequestHash({ environment: "SANDBOX", selected: {}, create: { payment: { name: "Pay" } } }),
    getSellerSetupRequestHash({ create: { payment: { name: "Pay" } }, selected: {}, environment: "SANDBOX" }),
  );
  const oldClaim = await claimSellerSetupOperation(client, { ...args, sellerAccountId: seller, connectionFingerprint: oldConnection });
  assert.equal(oldClaim.status, "CLAIMED");
  const oldFinished = await finishSellerSetupOperation(client, {
    ...args, sellerAccountId: seller, connectionFingerprint: oldConnection, leaseGeneration: oldClaim.leaseGeneration!, status: "COMPLETED", result: { selected: { payment: "old-account-policy" } },
  });

  assert.equal(oldFinished, true);
  const activeKeyArgs = { ...args, operationKey: "operation-key-active", requestHash: "d".repeat(64), sellerAccountId: seller, connectionFingerprint: oldConnection };
  const activeClaim = await claimSellerSetupOperation(client, activeKeyArgs);
  assert.equal(activeClaim.status, "CLAIMED");
  client.expireAll();
  const reconnected = await claimSellerSetupOperation(client, { ...activeKeyArgs, operationKey: "operation-key-reconnect", connectionFingerprint: newConnection, requestHash: "e".repeat(64) });
  assert.equal(reconnected.status, "RECOVERY_REQUIRED");
});

test("reconciles an interrupted operation after the same seller reconnects with a new operation key", async () => {
  const client = mockOperationRpc();
  const original = {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "e".repeat(64),
    connectionFingerprint: "f".repeat(64), operationKey: "operation-key-reconnect-old", requestHash: "9".repeat(64),
  };
  const claimed = await claimSellerSetupOperation(client, original);
  assert.equal(claimed.status, "CLAIMED");
  client.expireAll();
  const recovered = await claimSellerSetupOperation(client, {
    ...original, connectionFingerprint: "0".repeat(64), operationKey: "operation-key-reconnect-new",
  });
  assert.equal(recovered.status, "RECONCILE");
  assert.equal(await finishSellerSetupOperation(client, {
    ...original, connectionFingerprint: "0".repeat(64), operationKey: "operation-key-reconnect-new",
    leaseGeneration: recovered.leaseGeneration!, status: "COMPLETED", result: { selected: { payment: "reconciled" } },
  }), true);
});

test("failed operations are reclaimed only for reconciliation", async () => {
  const client = mockOperationRpc();
  const input = {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-failed", requestHash: "f".repeat(64),
  };
  const claim = await claimSellerSetupOperation(client, input);
  assert.equal(claim.status, "CLAIMED");
  const failed = await finishSellerSetupOperation(client, {
    ...input, leaseGeneration: claim.leaseGeneration!, status: "FAILED",
  });
  assert.equal(failed, true);
  const recovered = await claimSellerSetupOperation(client, input);
  assert.equal(recovered.status, "RECONCILE");
  assert.equal(recovered.leaseGeneration, claim.leaseGeneration! + 1);
});

test("operation result rejects token-shaped credential fields", async () => {
  const client = mockOperationRpc();
  const claim = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-secret", requestHash: "c".repeat(64),
  });
  assert.equal(claim.status, "CLAIMED");
  await assert.rejects(finishSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "a".repeat(64), connectionFingerprint: "b".repeat(64),
    operationKey: "operation-key-secret", requestHash: "c".repeat(64), leaseGeneration: claim.leaseGeneration!,
    status: "COMPLETED", result: { accessToken: "must-not-be-stored" },
  }), /credential/i);
});
