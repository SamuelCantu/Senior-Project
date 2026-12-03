import { createClient } from "@/lib/supabase/server";
import { getEbayAccessToken } from "@/lib/ebay/getAccessToken";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import {
  EbaySellerSetupError,
  getEbaySellerSetupData,
  type EbayPolicyKind,
  type EbaySellerEnvironment,
} from "@/lib/ebay/sellerSetup";
import { getDomesticShippingServices, runSellerSetupMutation, validateSellerSetupPlan } from "@/lib/ebay/sellerSetupMutations";
import { claimSellerSetupOperation, finishSellerSetupOperation, getSellerConnectionFingerprint, getSellerSetupRequestHash, getVerifiedSellerAccountId } from "@/lib/ebay/sellerSetupOperationTracking";
import { createAdminClient } from "@/lib/supabase/admin";
import { ProductionEbayLocationError } from "@/lib/ebay/productionLocations";
import { isProductionSellerSetupAllowed } from "@/lib/ebay/sellerSetupAuthorization";

export const runtime = "nodejs";

type SavedSetup = Partial<Record<EbayPolicyKind | "merchantLocationKey", string>>;
type SavedEnvironments = Partial<Record<EbaySellerEnvironment, SavedSetup>>;

function parseEnvironment(value: unknown): EbaySellerEnvironment | null {
  return value === "PRODUCTION" || value === "SANDBOX" ? value : null;
}

async function getContext() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  return error || !user ? null : { supabase, user };
}

function getSavedEnvironments(user: { user_metadata?: Record<string, unknown> }): SavedEnvironments {
  const value = user.user_metadata?.ebay_seller_setup;
  return value && typeof value === "object" && !Array.isArray(value) ? value as SavedEnvironments : {};
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new Error("Invalid seller setup request.");
  }
}

export async function GET(request: Request) {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });
  const environment = parseEnvironment(new URL(request.url).searchParams.get("environment"));
  if (!environment) return Response.json({ error: "Choose Production or Sandbox." }, { status: 400 });

  try {
    const token = environment === "PRODUCTION"
      ? await getProductionEbayAccessToken(context.user.id)
      : await getEbayAccessToken(context.user.id);
    const data = await getEbaySellerSetupData(context.user.id, environment, token);
    let shippingServices: Awaited<ReturnType<typeof getDomesticShippingServices>> = [];
    let shippingServicesError: string | undefined;
    try {
      shippingServices = await getDomesticShippingServices(token, environment);
    } catch (error) {
      shippingServicesError = error instanceof Error ? error.message : "Could not load supported shipping services.";
    }
    return Response.json({
      environment,
      marketplaceId: "EBAY_US",
      connected: true,
      productionMutationsEnabled: isProductionSellerSetupAllowed(context.user.id),
      shippingServices,
      shippingServicesError,
      ...data,
      selected: getSavedEnvironments(context.user)[environment] ?? {},
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("eBay seller setup load failed:", {
      environment,
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return Response.json({
      error: error instanceof Error ? error.message : "Could not load eBay seller setup.",
      category: error instanceof EbaySellerSetupError ? error.category : error instanceof ProductionEbayLocationError && (error.status === 401 || error.status === 403) ? "authorization" : "api",
      status: error instanceof EbaySellerSetupError || error instanceof ProductionEbayLocationError ? error.status : 502,
      errorCodes: error instanceof EbaySellerSetupError || error instanceof ProductionEbayLocationError ? error.errorCodes : [],
      reauthorize: error instanceof EbaySellerSetupError && error.category === "authorization" || error instanceof ProductionEbayLocationError && (error.status === 401 || error.status === 403),
    }, { status: error instanceof EbaySellerSetupError || error instanceof ProductionEbayLocationError ? error.status : 502 });
  }
}

export async function PUT(request: Request) {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });
  let body: { environment?: unknown; selected?: unknown };
  try {
    const value: unknown = await readJson(request);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid seller setup request.");
    body = value as { environment?: unknown; selected?: unknown };
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Invalid seller setup request." }, { status: 400 });
  }

  const environment = parseEnvironment(body.environment);
  if (!environment) return Response.json({ error: "Choose Production or Sandbox." }, { status: 400 });
  if (!body.selected || typeof body.selected !== "object" || Array.isArray(body.selected)) {
    return Response.json({ error: "Choose seller defaults." }, { status: 400 });
  }
  const selected = body.selected as SavedSetup;
  const policyKinds: EbayPolicyKind[] = ["payment", "fulfillment", "return"];
  const allowedFields = ["merchantLocationKey", ...policyKinds];
  if (Object.entries(selected).some(([key, value]) => !allowedFields.includes(key) || typeof value !== "string")) {
    return Response.json({ error: "Seller defaults contain invalid values." }, { status: 400 });
  }

  try {
    const available = await getEbaySellerSetupData(context.user.id, environment);
    if (selected.merchantLocationKey && !available.locations.some((location) => location.merchantLocationKey === selected.merchantLocationKey)) {
      return Response.json({ error: "The selected inventory location is not enabled on this eBay account. Refresh the list and choose an available location." }, { status: 400 });
    }
    for (const kind of policyKinds) {
      const selectedId = selected[kind];
      if (selectedId && !available.policies[kind].some((policy) => policy.id === selectedId)) {
        return Response.json({ error: `The selected ${kind} policy is no longer available on this eBay account. Refresh the list and choose an available policy.` }, { status: 400 });
      }
    }
    const current = getSavedEnvironments(context.user);
    const saved = await context.supabase.auth.updateUser({
      data: { ebay_seller_setup: { ...current, [environment]: selected } },
    });
    if (saved.error || !saved.data.user) {
      console.error("Could not save eBay seller setup:", saved.error?.message ?? "No user returned from update");
      return Response.json({ error: "Could not save your eBay seller defaults. Please try again." }, { status: 500 });
    }
    return Response.json({ success: true, selected });
  } catch (error) {
    console.error("eBay seller setup validation failed:", {
      environment,
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return Response.json({ error: error instanceof Error ? error.message : "Could not validate seller defaults." }, { status: 502 });
  }
}

async function getVerifiedSellerIdentity(token: string, environment: EbaySellerEnvironment) {
  const endpoint = environment === "PRODUCTION" ? "https://api.ebay.com/ws/api.dll" : "https://api.sandbox.ebay.com/ws/api.dll";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-EBAY-API-CALL-NAME": "GetUser",
      "X-EBAY-API-SITEID": "0",
      "X-EBAY-API-COMPATIBILITY-LEVEL": "1429",
      "Content-Type": "text/xml",
      Accept: "text/xml",
    },
    body: '<?xml version="1.0" encoding="utf-8"?><GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents"><DetailLevel>ReturnSummary</DetailLevel></GetUserRequest>',
    cache: "no-store",
  });
  const xml = await response.text();
  if (!response.ok || /<Ack>Failure<\/Ack>/i.test(xml)) throw new Error("Could not verify the connected eBay seller identity.");
  const userId = /<UserID(?:\s[^>]*)?>([^<]+)<\/UserID>/i.exec(xml)?.[1]?.trim();
  if (!userId) throw new Error("eBay did not return a verified seller identity. Reconnect the account and try again.");
  return userId;
}

export async function POST(request: Request) {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });
  let plan: ReturnType<typeof validateSellerSetupPlan>;
  try {
    plan = validateSellerSetupPlan(await readJson(request));
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Invalid seller setup request." }, { status: 400 });
  }
  if (plan.environment === "PRODUCTION" && !isProductionSellerSetupAllowed(context.user.id)) {
    return Response.json({ error: "Production seller setup is not enabled for this account." }, { status: 403 });
  }
  if (plan.environment === "SANDBOX" && process.env.EBAY_SELLER_SETUP_SANDBOX_MUTATIONS_ENABLED !== "true") {
    return Response.json({ error: "Sandbox creation is paused until the operation-tracking migration and Sandbox validation are complete. Your reviewed settings were not submitted to eBay." }, { status: 503 });
  }

  let leaseGeneration: number | null = null;
  let accountIdentity: { id: string; connected_at: string } | null = null;
  const admin = createAdminClient();
  try {
    const accountResult = await admin.from("marketplace_accounts")
      .select("id, connected_at")
      .eq("user_id", context.user.id)
      .eq("marketplace", "EBAY")
      .eq("environment", plan.environment)
      .single();
    if (accountResult.error || !accountResult.data?.connected_at) throw new Error(`Could not verify the connected eBay ${plan.environment === "PRODUCTION" ? "Production" : "Sandbox"} account identity.`);
    accountIdentity = { id: accountResult.data.id, connected_at: accountResult.data.connected_at };
    const token = plan.environment === "PRODUCTION"
      ? await getProductionEbayAccessToken(context.user.id)
      : await getEbayAccessToken(context.user.id);
    const verifiedSellerId = await getVerifiedSellerIdentity(token, plan.environment);
    const sellerAccountId = getVerifiedSellerAccountId(verifiedSellerId);
    const connectionFingerprint = getSellerConnectionFingerprint(accountIdentity.id, accountIdentity.connected_at);
    const requestHash = getSellerSetupRequestHash({ environment: plan.environment, selected: plan.selected, create: plan.create });
    const claim = await claimSellerSetupOperation(admin, {
      userId: context.user.id,
      environment: plan.environment,
      sellerAccountId,
      connectionFingerprint,
      operationKey: plan.operationKey,
      requestHash,
    });
    if (claim.status === "BUSY") return Response.json({ error: `Another seller setup operation is running for this ${plan.environment === "PRODUCTION" ? "Production" : "Sandbox"} account. Wait, refresh, and retry.` }, { status: 409 });
    if (claim.status === "CONFLICT") return Response.json({ error: "This operation key was already used for different settings. Review the setup and start a new operation." }, { status: 409 });
    if (claim.status === "RECOVERY_REQUIRED") return Response.json({ error: "An earlier setup attempt for this account needs recovery. No new configurations were created; contact support before retrying." }, { status: 409 });
    if (claim.status === "COMPLETED") {
      const cached = claim.cachedResult as { selected?: SavedSetup } | null;
      if (!cached?.selected) throw new Error("The saved operation result is incomplete; contact support before retrying.");
      const available = await getEbaySellerSetupData(context.user.id, plan.environment);
      if (cached.selected.merchantLocationKey && !available.locations.some((location) => location.merchantLocationKey === cached.selected?.merchantLocationKey)) throw new Error("The completed operation points to an unavailable location. Refresh setup before continuing.");
      for (const kind of ["fulfillment", "payment", "return"] as const) {
        const id = cached.selected[kind];
        if (id && !available.policies[kind].some((policy) => policy.id === id)) throw new Error(`The completed operation points to an unavailable ${kind} policy. Refresh setup before continuing.`);
      }
      const saved = await context.supabase.auth.updateUser({ data: { ebay_seller_setup: { ...getSavedEnvironments(context.user), [plan.environment]: cached.selected } } });
      if (saved.error || !saved.data.user) throw new Error("The setup was completed, but ListNexus could not save the selections. Retry this same operation to save them.");
      return Response.json({ success: true, ...cached, operationKey: plan.operationKey });
    }
    if (claim.leaseGeneration === null) throw new Error("The setup operation lease could not be verified.");
    leaseGeneration = claim.leaseGeneration;
    const result = await runSellerSetupMutation(plan, token, fetch, { reconcileOnly: claim.status === "RECONCILE" });
    const finished = await finishSellerSetupOperation(admin, {
      userId: context.user.id,
      environment: plan.environment,
      sellerAccountId,
      connectionFingerprint,
      operationKey: plan.operationKey,
      requestHash,
      leaseGeneration,
      status: "COMPLETED",
      result: { selected: result.selected, created: result.created },
    });
    if (!finished) throw new Error("eBay setup may have completed, but the operation lease expired before ListNexus could confirm it. Refresh and recover; do not start another operation yet.");
    const saved = await context.supabase.auth.updateUser({
      data: { ebay_seller_setup: { ...getSavedEnvironments(context.user), [plan.environment]: result.selected } },
    });
    if (saved.error || !saved.data.user) throw new Error("eBay setup completed, but ListNexus could not save the policy selections. Retry this same operation to save them.");
    return Response.json({ success: true, ...result });
  } catch (error) {
    if (leaseGeneration !== null && accountIdentity) {
      try {
        const token = plan.environment === "PRODUCTION"
          ? await getProductionEbayAccessToken(context.user.id)
          : await getEbayAccessToken(context.user.id);
        const verifiedSellerId = await getVerifiedSellerIdentity(token, plan.environment);
        const sellerAccountId = getVerifiedSellerAccountId(verifiedSellerId);
        const connectionFingerprint = getSellerConnectionFingerprint(accountIdentity.id, accountIdentity.connected_at);
        const requestHash = getSellerSetupRequestHash({ environment: plan.environment, selected: plan.selected, create: plan.create });
        await finishSellerSetupOperation(admin, {
          userId: context.user.id,
          environment: plan.environment,
          sellerAccountId,
          connectionFingerprint,
          operationKey: plan.operationKey,
          requestHash,
          leaseGeneration,
          status: "FAILED",
        });
      } catch (trackingError) {
        console.error("Could not record incomplete eBay seller setup operation:", trackingError instanceof Error ? trackingError.message : "Unknown tracking error");
      }
    }
    const message = error instanceof Error ? error.message : "Could not complete eBay seller setup.";
    console.error(`eBay ${plan.environment === "PRODUCTION" ? "Production" : "Sandbox"} seller setup failed:`, message);
    return Response.json({ error: message }, { status: /migration|claim_ebay_seller_setup_operation|finish_ebay_seller_setup_operation/i.test(message) ? 503 : 502 });
  }
}
