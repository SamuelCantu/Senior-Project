import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getEbayAccessToken } from "@/lib/ebay/getAccessToken";
import { getProductionEbayAccessToken } from "@/lib/ebay/getProductionAccessToken";
import { BusinessPolicyEnrollmentError, enableBusinessPolicyEnrollment } from "@/lib/ebay/businessPolicyEnrollment";
import { getEbaySellerSetupData, type EbaySellerEnvironment } from "@/lib/ebay/sellerSetup";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return Response.json({ error: "You must be logged into ListNexus." }, { status: 401 });

  let environment: unknown;
  let confirmed: unknown;
  try {
    const body: unknown = await request.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      environment = (body as Record<string, unknown>).environment;
      confirmed = (body as Record<string, unknown>).confirmed;
    }
  } catch {
    return Response.json({ error: "Confirm the Business Policies enrollment request." }, { status: 400 });
  }
  if (environment !== "PRODUCTION" && environment !== "SANDBOX") {
    return Response.json({ error: "Choose the eBay environment to enroll." }, { status: 400 });
  }
  if (confirmed !== true) return Response.json({ error: "Explicit confirmation is required before enrolling in Business Policies." }, { status: 400 });

  const sellerEnvironment: EbaySellerEnvironment = environment;
  try {
    const admin = createAdminClient();
    const { data: account, error: accountError } = await admin
      .from("marketplace_accounts")
      .select("scope")
      .eq("user_id", user.id)
      .eq("marketplace", "EBAY")
      .eq("environment", sellerEnvironment)
      .single();
    const accountScopes = account && typeof account.scope === "string" ? account.scope.split(/\s+/) : [];
    if (accountError || !accountScopes.includes("https://api.ebay.com/oauth/api_scope/sell.account")) {
      return Response.json({
        error: "This eBay connection does not include the sell.account permission required for enrollment. Reconnect eBay and grant account access.",
        category: "authorization",
      }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }

    const token = sellerEnvironment === "PRODUCTION"
      ? await getProductionEbayAccessToken(user.id)
      : await getEbayAccessToken(user.id);
    const result = await enableBusinessPolicyEnrollment(sellerEnvironment, token);
    let setup: Awaited<ReturnType<typeof getEbaySellerSetupData>> | null = null;
    let setupError: string | undefined;
    try {
      setup = await getEbaySellerSetupData(user.id, sellerEnvironment, token);
    } catch {
      setupError = "Enrollment was checked, but seller configurations could not be refreshed. Use Refresh eBay lists to retry.";
    }
    if (result === "pending") {
      return Response.json({
        success: false,
        pending: true,
        message: "eBay has not confirmed enrollment yet. Do not submit again; refresh seller setup to check the status.",
        setup,
        ...(setupError ? { setupError } : {}),
      }, { status: 202, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json({
      success: true,
      alreadyEnabled: result === "already-enabled",
      message: result === "already-enabled" ? "Business Policies were already enabled." : "Business Policies enrollment was confirmed by eBay.",
      setup,
      ...(setupError ? { setupError } : {}),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (failure) {
    const status = failure instanceof BusinessPolicyEnrollmentError ? failure.status : 502;
    console.error("eBay Business Policies enrollment failed:", {
      environment: sellerEnvironment,
      status,
      message: failure instanceof Error ? failure.message : "Unknown enrollment error",
    });
    return Response.json({
      error: failure instanceof Error ? failure.message : "Could not enable eBay Business Policies.",
      status,
      category: failure instanceof BusinessPolicyEnrollmentError && (status === 401 || status === 403) ? "authorization" : "api",
    }, { status: status >= 400 && status < 600 ? status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
