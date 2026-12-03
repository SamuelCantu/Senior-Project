import assert from "node:assert/strict";
import test from "node:test";
import { runSellerSetupMutation } from "../src/lib/ebay/sellerSetupMutations.ts";
import { getEbaySellerSetupData } from "../src/lib/ebay/sellerSetup.ts";
import { enableBusinessPolicyEnrollment } from "../src/lib/ebay/businessPolicyEnrollment.ts";
import {
  claimSellerSetupOperation,
  finishSellerSetupOperation,
  getSellerConnectionFingerprint,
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

function shippingXml() {
  return `<?xml version="1.0"?><GeteBayDetailsResponse><Ack>Success</Ack><ShippingServiceDetails><Description>USPS Priority Mail</Description><ShippingService>USPSPriority</ShippingService><ShippingCarrier>USPS</ShippingCarrier><ValidForSellingFlow>true</ValidForSellingFlow><InternationalService>false</InternationalService><ServiceType>Flat</ServiceType></ShippingServiceDetails></GeteBayDetailsResponse>`;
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
    if (url.includes("/ws/api.dll")) return new Response(shippingXml(), { status: 200 });
    if (url.endsWith("/privilege")) return Response.json({ sellerRegistrationCompleted: options.registration !== false });
    if (options.denied && url.endsWith("/program/get_opted_in_programs")) return new Response("{}", { status: 403 });
    if (url.endsWith("/program/get_opted_in_programs")) return Response.json({ programs: [{ programType: "SELLING_POLICY_MANAGEMENT" }] });
    if (url.endsWith("/program/opt_in")) return Response.json({});
    if (url.includes("/sell/account/v1/") && url.includes("_policy?")) {
      const kind = url.includes("fulfillment_policy?") ? "fulfillment" : url.includes("payment_policy?") ? "payment" : "return";
      const idKey = kind === "fulfillment" ? "fulfillmentPolicyId" : kind === "payment" ? "paymentPolicyId" : "returnPolicyId";
      const collection = kind === "fulfillment" ? "fulfillmentPolicies" : kind === "payment" ? "paymentPolicies" : "returnPolicies";
      const entries: Record<string, string>[] = [];
      const existingId = policies[kind];
      if (existingId) entries.push({ [idKey]: existingId, name: kind === "fulfillment" && options.ambiguousFulfillment ? options.ambiguousFulfillmentName ?? "Existing" : "Existing" });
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

function mockOperationRpc() {
  const operations = new Map<string, { status: string; expires: number; generation: number; result: unknown; requestHash: string }>();
  const locks = new Map<string, { key: string; expires: number; generation: number }>();
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const user = String(args.p_user_id);
    const environment = String(args.p_environment);
    const seller = String(args.p_seller_account_id);
    const key = String(args.p_operation_key);
    const requestHash = String(args.p_request_hash);
    const leaseKey = `${user}:${environment}:${seller}`;
    const opKey = `${leaseKey}:${key}`;
    const now = Date.now();
    if (name === "claim_ebay_seller_setup_operation") {
      let operation = operations.get(opKey);
      if (operation && operation.requestHash !== requestHash) return { data: [{ claim_status: "CONFLICT" }], error: null };
      if (operation?.status === "COMPLETED") return { data: [{ claim_status: "COMPLETED", cached_result: operation.result, lease_generation: operation.generation }], error: null };
      const lock = locks.get(leaseKey);
      if (lock && lock.expires > now && lock.key !== key) return { data: [{ claim_status: "BUSY" }], error: null };
      const generation = Math.max(operation?.generation ?? 0, lock?.generation ?? 0) + 1;
      operation = { status: "IN_PROGRESS", expires: now + 600_000, generation, result: {}, requestHash };
      operations.set(opKey, operation);
      locks.set(leaseKey, { key, expires: operation.expires, generation });
      return { data: [{ claim_status: "CLAIMED", lease_generation: generation }], error: null };
    }
    if (JSON.stringify(args.p_result).match(/access.?token|refresh.?token|credential|authorization/i)) {
      return { data: null, error: { message: "Result contains a credential field." } };
    }
    const operation = operations.get(opKey);
    const lock = locks.get(leaseKey);
    if (!operation || !lock || operation.requestHash !== requestHash || operation.generation !== args.p_lease_generation || lock.key !== key || lock.generation !== args.p_lease_generation || lock.expires <= now) {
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
  const common = { userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint", requestHash: "a".repeat(64) };
  const [first, second] = await Promise.all([
    claimSellerSetupOperation(client, { ...common, operationKey: "operation-key-0001" }),
    claimSellerSetupOperation(client, { ...common, operationKey: "operation-key-0002" }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), ["BUSY", "CLAIMED"].sort());
});

test("expired claims get a new generation and cannot finalize over the newer claim", async () => {
  const client = mockOperationRpc();
  const claim = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint",
    operationKey: "operation-key-expire", requestHash: "b".repeat(64),
  });
  assert.equal(claim.status, "CLAIMED");
  assert.equal(claim.leaseGeneration, 1);
  client.expireAll();
  const replacement = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint",
    operationKey: "operation-key-expire", requestHash: "b".repeat(64),
  });
  assert.equal(replacement.status, "CLAIMED");
  assert.equal(replacement.leaseGeneration, 2);
  const staleFinish = await finishSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint",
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
  const oldSeller = getSellerConnectionFingerprint("account-row", "2026-01-01T00:00:00.000Z", "verified-seller-a");
  const newSeller = getSellerConnectionFingerprint("account-row", "2026-02-01T00:00:00.000Z", "verified-seller-b");
  assert.notEqual(oldSeller, newSeller);
  assert.equal(
    getSellerSetupRequestHash({ environment: "SANDBOX", selected: {}, create: { payment: { name: "Pay" } } }),
    getSellerSetupRequestHash({ create: { payment: { name: "Pay" } }, selected: {}, environment: "SANDBOX" }),
  );
  const oldClaim = await claimSellerSetupOperation(client, { ...args, sellerAccountId: oldSeller });
  assert.equal(oldClaim.status, "CLAIMED");
  const oldFinished = await finishSellerSetupOperation(client, {
    ...args, sellerAccountId: oldSeller, leaseGeneration: oldClaim.leaseGeneration!, status: "COMPLETED", result: { selected: { payment: "old-account-policy" } },
  });
  assert.equal(oldFinished, true);
  const newClaim = await claimSellerSetupOperation(client, { ...args, sellerAccountId: newSeller });
  assert.equal(newClaim.status, "CLAIMED");
  assert.equal(newClaim.cachedResult, undefined);
});

test("operation result rejects token-shaped credential fields", async () => {
  const client = mockOperationRpc();
  const claim = await claimSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint",
    operationKey: "operation-key-secret", requestHash: "c".repeat(64),
  });
  assert.equal(claim.status, "CLAIMED");
  await assert.rejects(finishSellerSetupOperation(client, {
    userId: "user-1", environment: "SANDBOX", sellerAccountId: "seller-fingerprint",
    operationKey: "operation-key-secret", requestHash: "c".repeat(64), leaseGeneration: claim.leaseGeneration!,
    status: "COMPLETED", result: { accessToken: "must-not-be-stored" },
  }), /credential/i);
});
