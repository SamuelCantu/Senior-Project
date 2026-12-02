import { createClient } from "@/lib/supabase/server";
import {
  getEbaySellerSetupData,
  type EbayPolicyKind,
  type EbaySellerEnvironment,
} from "@/lib/ebay/sellerSetup";

export const runtime = "nodejs";

type SavedSetup = Partial<Record<EbayPolicyKind | "merchantLocationKey", string>>;

function parseEnvironment(value: unknown): EbaySellerEnvironment | null {
  return value === "PRODUCTION" || value === "SANDBOX" ? value : null;
}

async function getContext() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  return error || !user ? null : { supabase, user };
}

export async function GET(request: Request) {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });

  const environment = parseEnvironment(new URL(request.url).searchParams.get("environment"));
  if (!environment) return Response.json({ error: "Choose Production or Sandbox." }, { status: 400 });

  try {
    const data = await getEbaySellerSetupData(context.user.id, environment);
    const saved = context.user.user_metadata?.ebay_seller_setup as
      | Partial<Record<EbaySellerEnvironment, SavedSetup>> | undefined;
    return Response.json({
      environment,
      marketplaceId: "EBAY_US",
      connected: true,
      ...data,
      selected: saved?.[environment] ?? {},
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("eBay seller setup load failed:", {
      environment,
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return Response.json({
      error: error instanceof Error ? error.message : "Could not load eBay seller setup.",
    }, { status: 502 });
  }
}

export async function PUT(request: Request) {
  const context = await getContext();
  if (!context) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });

  let body: { environment?: unknown; selected?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid seller setup request." }, { status: 400 });
  }

  const environment = parseEnvironment(body.environment);
  if (!environment || !body.selected || typeof body.selected !== "object" || Array.isArray(body.selected)) {
    return Response.json({ error: "Choose an environment and seller defaults." }, { status: 400 });
  }

  const selected = body.selected as SavedSetup;
  const policyKinds: EbayPolicyKind[] = ["payment", "fulfillment", "return"];
  const allowedFields = ["merchantLocationKey", ...policyKinds];
  if (Object.entries(selected).some(([key, value]) => !allowedFields.includes(key) || typeof value !== "string")) {
    return Response.json({ error: "Seller defaults contain invalid values." }, { status: 400 });
  }

  try {
    const available = await getEbaySellerSetupData(context.user.id, environment);
    if (selected.merchantLocationKey && !available.locations.some(
      (location) => location.merchantLocationKey === selected.merchantLocationKey
    )) {
      return Response.json({ error: "The selected inventory location is not enabled on this eBay account. Refresh the list and choose an available location." }, { status: 400 });
    }

    for (const kind of policyKinds) {
      const selectedId = selected[kind];
      if (selectedId && !available.policies[kind].some((policy) => policy.id === selectedId)) {
        return Response.json({ error: `The selected ${kind} policy is no longer available on this eBay account. Refresh the list and choose an available policy.` }, { status: 400 });
      }
    }

    const current = context.user.user_metadata?.ebay_seller_setup as
      | Partial<Record<EbaySellerEnvironment, SavedSetup>> | undefined;
    const { data, error } = await context.supabase.auth.updateUser({
      data: { ebay_seller_setup: { ...current, [environment]: selected } },
    });
    if (error || !data.user) {
      console.error("Could not save eBay seller setup:", error?.message ?? "No user returned from update");
      return Response.json({ error: "Could not save your eBay seller defaults. Please try again." }, { status: 500 });
    }
    return Response.json({ success: true, selected });
  } catch (error) {
    console.error("eBay seller setup validation failed:", {
      environment,
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return Response.json({
      error: error instanceof Error ? error.message : "Could not validate seller defaults.",
    }, { status: 502 });
  }
}
