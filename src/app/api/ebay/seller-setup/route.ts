import { createClient } from "@/lib/supabase/server";
import { getEbayAccessToken } from "@/lib/ebay/getAccessToken";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import {
  EbaySellerSetupError,
  getEbaySellerSetupData,
  type EbayPolicyKind,
  type EbaySellerEnvironment,
} from "@/lib/ebay/sellerSetup";
import { getDomesticShippingServices } from "@/lib/ebay/sellerSetupMutations";
import { ProductionEbayLocationError } from "@/lib/ebay/productionLocations";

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

export async function POST() {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });

  return Response.json({ error: "eBay policy and inventory-location creation is temporarily disabled in Sandbox and Production. Existing seller diagnostics and configuration selection remain available." }, { status: 403 });
}
