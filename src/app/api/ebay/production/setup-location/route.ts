import { createClient } from "@/lib/supabase/server";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import { getProductionEbayLocations } from "@/lib/ebay/productionLocations";

export const runtime = "nodejs";

async function getAuthenticatedUser() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  return error ? null : user;
}

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });
  }

  try {
    const token = await getProductionEbayAccessToken(user.id);
    const locations = await getProductionEbayLocations(token);
    return Response.json({ locations });
  } catch (error) {
    console.error("Production eBay location retrieval failed:", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return Response.json(
      { error: "Could not retrieve enabled eBay Production locations." },
      { status: 502 }
    );
  }
}

export async function POST() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });
  }
  return Response.json(
    { error: "eBay inventory-location creation is temporarily disabled in Production. Existing locations can still be selected in Settings." },
    { status: 403 }
  );
}
