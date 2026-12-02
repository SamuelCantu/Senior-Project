import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ListingState = "active-production" | "sandbox-only" | "not-active";

function logQueryFailure(operation: string, error: {
  code?: string;
  message: string;
  details?: string | null;
  hint?: string | null;
}) {
  console.error(`Inventory classification ${operation} failed:`, {
    code: error.code,
    message: error.message,
    details: error.details,
    hint: error.hint,
  });
}

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      if (authError) logQueryFailure("authentication", authError);
      return Response.json({ error: "Sign in to view inventory." }, { status: 401 });
    }

    const admin = createAdminClient();
    const { data: products, error: productsError } = await admin
      .from("products")
      .select("id")
      .eq("user_id", user.id);

    if (productsError) {
      logQueryFailure("owned product lookup", productsError);
      return Response.json({ error: "Could not load your inventory classifications." }, { status: 500 });
    }

    const productIds = (products ?? []).map((product) => product.id);
    if (productIds.length === 0) {
      return Response.json({ classifications: {}, activeListingCount: 0 });
    }

    const { data: listings, error: listingsError } = await admin
      .from("marketplace_listings")
      .select("product_id, environment, status, external_listing_id")
      .in("product_id", productIds)
      .eq("marketplace", "EBAY");

    if (listingsError) {
      logQueryFailure("eBay mapping lookup", listingsError);
      return Response.json({ error: "Could not determine your eBay Production inventory." }, { status: 500 });
    }

    const states: Record<string, ListingState> = {};
    const productionListingIds: Record<string, string[]> = {};
    let activeListingCount = 0;
    for (const listing of listings ?? []) {
      if (listing.environment === "PRODUCTION" && listing.status === "ACTIVE") {
        states[listing.product_id] = "active-production";
        activeListingCount += 1;
        const listingId = typeof listing.external_listing_id === "string"
          ? listing.external_listing_id.trim()
          : "";
        if (listingId && /^[A-Za-z0-9-]+$/.test(listingId)) {
          const ids = productionListingIds[listing.product_id] ?? [];
          if (!ids.includes(listingId)) ids.push(listingId);
          productionListingIds[listing.product_id] = ids;
        }
      } else if (listing.environment === "SANDBOX" && !states[listing.product_id]) {
        states[listing.product_id] = "sandbox-only";
      }
    }

    return Response.json({
      classifications: Object.fromEntries(
        productIds.map((id) => [id, states[id] ?? "not-active"])
      ),
      productionListingIds,
      activeListingCount,
    });
  } catch (error) {
    console.error("Inventory classification endpoint failed:", error instanceof Error ? error.message : "Unknown error");
    return Response.json({ error: "Could not load inventory classifications. Please try again." }, { status: 500 });
  }
}
