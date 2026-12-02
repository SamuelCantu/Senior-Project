import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getProductionEbayAccessTokenWithStatus } from "@/lib/ebay/getProductionAccessToken";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EBAY_INVENTORY_API = "https://api.ebay.com/sell/inventory/v1";

type EbayOffer = {
  offerId?: string;
  status?: string;
  listingId?: string;
  listing?: { listingId?: string; status?: string };
};

type VerificationResult = {
  productId: string;
  title: string;
  sku: string | null;
  mappingId: string;
  listingId: string | null;
  offerId: string | null;
  storedStatus: string;
  result: "confirmed-active" | "ended-inactive" | "unable-to-verify";
  ebayStatus: string | null;
  message: string;
};

async function verifyOffer(
  offerId: string,
  listingId: string | null,
  token: string
): Promise<{ result: VerificationResult["result"]; ebayStatus: string | null; message: string }> {
  const response = await fetch(`${EBAY_INVENTORY_API}/offer/${encodeURIComponent(offerId)}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Accept-Language": "en-US",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    return {
      result: "unable-to-verify",
      ebayStatus: null,
      message: response.status === 404
        ? "eBay did not find this offer. A missing offer alone does not confirm that the listing ended."
        : `eBay could not verify this offer (HTTP ${response.status}). No listing or mapping changes were made.`,
    };
  }

  let offer: EbayOffer;
  try {
    offer = await response.json() as EbayOffer;
  } catch {
    return {
      result: "unable-to-verify",
      ebayStatus: null,
      message: "eBay returned an unreadable offer response. No listing or mapping changes were made.",
    };
  }

  const remoteOfferId = offer.offerId == null ? null : String(offer.offerId);
  const remoteListingId = offer.listing?.listingId ?? offer.listingId ?? null;
  if ((remoteOfferId && remoteOfferId !== offerId) ||
      (listingId && (!remoteListingId || String(remoteListingId) !== listingId))) {
    return {
      result: "unable-to-verify",
      ebayStatus: offer.status ?? null,
      message: "eBay returned an offer or listing ID that does not match the saved mapping.",
    };
  }

  const status = String(offer.listing?.status ?? offer.status ?? "").toUpperCase();
  if (status === "PUBLISHED" || status === "ACTIVE") {
    return {
      result: "confirmed-active",
      ebayStatus: status,
      message: "eBay reports this Production offer as published/active.",
    };
  }
  if (["UNPUBLISHED", "WITHDRAWN", "ENDED", "INACTIVE", "COMPLETED"].includes(status)) {
    return {
      result: "ended-inactive",
      ebayStatus: status,
      message: "eBay reports this Production offer as unpublished or inactive.",
    };
  }
  return {
    result: "unable-to-verify",
    ebayStatus: status || null,
    message: status
      ? `eBay returned an unrecognized offer status (${status}).`
      : "eBay did not provide a status for this offer.",
  };
}

export async function POST(request: Request) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).origin !== new URL(request.url).origin) {
      return Response.json({ error: "Request origin could not be verified." }, { status: 403 });
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return Response.json({ error: "Sign in to verify eBay listings." }, { status: 401 });
    }

    const admin = createAdminClient();
    const { data: products, error: productsError } = await admin
      .from("products")
      .select("id,sku,title")
      .eq("user_id", user.id);
    if (productsError) {
      console.error("eBay listing verification product lookup failed:", productsError.code, productsError.message);
      return Response.json({ error: "Could not load your products for eBay verification." }, { status: 500 });
    }

    const ownedProducts = products ?? [];
    if (ownedProducts.length === 0) {
      return Response.json({ results: [], marketplaceChanges: false, mappingsChanged: false });
    }

    const productById = new Map(ownedProducts.map((product) => [product.id, product]));
    const { data: mappings, error: mappingsError } = await admin
      .from("marketplace_listings")
      .select("id,product_id,external_offer_id,external_listing_id,status")
      .in("product_id", ownedProducts.map((product) => product.id))
      .eq("marketplace", "EBAY")
      .eq("environment", "PRODUCTION");
    if (mappingsError) {
      console.error("eBay listing verification mapping lookup failed:", mappingsError.code, mappingsError.message);
      return Response.json({ error: "Could not load your eBay Production listing mappings." }, { status: 500 });
    }

    if (!mappings?.length) {
      return Response.json({ results: [], noMappings: true, marketplaceChanges: false, mappingsChanged: false });
    }

    // This uses the saved Production connection. If expired, the existing OAuth
    // refresh helper obtains and saves a replacement access token; it does not
    // publish, revise, end, or otherwise modify any eBay listing.
    const { accessToken: token, refreshed } = await getProductionEbayAccessTokenWithStatus(user.id);
    const results = await Promise.all(mappings.map(async (mapping): Promise<VerificationResult> => {
      const product = productById.get(mapping.product_id);
      const offerId = mapping.external_offer_id == null ? null : String(mapping.external_offer_id);
      const listingId = mapping.external_listing_id == null ? null : String(mapping.external_listing_id);
      const resultBase = {
        productId: mapping.product_id,
        title: product?.title ?? "Unknown product",
        sku: product?.sku ?? null,
        mappingId: mapping.id,
        listingId,
        offerId,
        storedStatus: mapping.status,
      };

      if (!offerId || !listingId) {
        return {
          ...resultBase,
          result: "unable-to-verify",
          ebayStatus: null,
          message: "The saved Production mapping is missing an offer or listing ID.",
        };
      }

      try {
        return { ...resultBase, ...await verifyOffer(offerId, listingId, token) };
      } catch (error) {
        console.error("eBay Production offer verification request failed:", {
          mappingId: mapping.id,
          message: error instanceof Error ? error.message : "Unknown error",
        });
        return {
          ...resultBase,
          result: "unable-to-verify",
          ebayStatus: null,
          message: "Could not complete the eBay request. No listing or mapping changes were made.",
        };
      }
    }));

    return Response.json({
      results,
      marketplaceChanges: false,
      mappingsChanged: false,
      tokenRefreshed: refreshed,
      note: "Verification uses eBay GET requests only. An expired access token may be refreshed and saved through the existing authorized OAuth flow.",
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown error";
    console.error("eBay Production listing verification failed:", detail);
    const userMessage = detail.includes("not connected")
      ? "Connect an eBay Production account before verifying listings."
      : detail.includes("refresh token")
        ? "The saved eBay Production authorization cannot be refreshed. Reconnect the account and try again."
        : detail.includes("credentials")
          ? "eBay Production authorization is not configured correctly. Contact support."
          : "Could not verify eBay Production listings. Check the connection and try again.";
    return Response.json({
      error: userMessage,
      marketplaceChanges: false,
      mappingsChanged: false,
    }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
