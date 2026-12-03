"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import AuthNav from "@/components/AuthNav";

const EBAY_OAUTH_MESSAGES = {
  connected: "Your eBay Production account is connected.",
  denied: "eBay authorization was declined. You can try again.",
  "invalid-state": "The authorization session expired or could not be verified. Please try again.",
  "transaction-check-failed": "Could not verify the eBay authorization session. Please try again.",
  "missing-code": "eBay did not return an authorization code. Please try again.",
  "configuration-missing": "eBay Production connection is not configured correctly. Please contact support.",
  "token-exchange-failed": "eBay could not complete authorization. Please try again.",
  "invalid-token-response": "eBay returned an invalid authorization response. Please try again.",
  "connection-check-failed": "Could not verify the existing eBay connection.",
  "save-failed": "Authorization succeeded, but ListNexus could not save the connection.",
  "connection-failed": "Could not complete the eBay connection. Please try again.",
  "login-required": "Please sign in again before connecting eBay.",
  "start-failed": "Could not start eBay authorization. Please try again.",
  "popup-cancelled": "eBay authorization was canceled. Your account is still disconnected. You can try again whenever you’re ready.",
} as const;

type EbayOAuthResult = keyof typeof EBAY_OAUTH_MESSAGES;

function isEbayOAuthResult(value: unknown): value is EbayOAuthResult {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(EBAY_OAUTH_MESSAGES, value);
}

const EBAY_POPUP_MESSAGE_TYPE = "listnexus:ebay-production-oauth-complete";

type ListingVerificationResult = {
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

type SellerEnvironment = "PRODUCTION" | "SANDBOX";
type SellerPolicyKind = "payment" | "fulfillment" | "return";
type SellerPolicy = { id: string; name: string };
type SellerLocation = { merchantLocationKey: string; name: string };
type SellerSetupSelection = Partial<Record<SellerPolicyKind | "merchantLocationKey", string>>;
type SellerShippingService = { carrierCode: string; serviceCode: string; description: string };
type SellerSetupMode = Record<SellerPolicyKind | "merchantLocationKey", "existing" | "create">;
type SellerSetupDraft = {
  fulfillmentName: string; serviceCode: string; freeShipping: boolean; shippingCost: string; handlingDays: number;
  paymentName: string; immediatePay: boolean;
  returnName: string; accepted: boolean; returnDays: 30 | 60; payer: "BUYER" | "SELLER";
  locationName: string; postalCode: string; city: string; stateOrProvince: string;
};
type SellerSetupResponse = {
  environment: SellerEnvironment;
  marketplaceId: string;
  connected: boolean;
  productionMutationsEnabled: boolean;
  locations: SellerLocation[];
  policies: Record<SellerPolicyKind, SellerPolicy[]>;
  selected: SellerSetupSelection;
  shippingServices: SellerShippingService[];
  shippingServicesError?: string;
  readiness: {
    scopes: { account: boolean; inventory: boolean };
    sellerRegistrationCompleted: boolean | null;
    sellingPolicyManagement: boolean | null;
    errors: Record<string, { category: "authorization" | "api"; status: number; message: string; errorCodes: number[]; details: Array<{ errorId?: number; domain?: string; message?: string; longMessage?: string }> } | undefined>;
    missingPolicies: SellerPolicyKind[];
  };
};

export default function SettingsPage() {
  const router = useRouter();

  const [nameInput, setNameInput] = useState("");
  const [email, setEmail] = useState("");
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [message, setMessage] = useState("");
  const darkMode = useSyncExternalStore(
    (callback) => {
      window.addEventListener("listnexus-theme-change", callback);
      return () => window.removeEventListener("listnexus-theme-change", callback);
    },
    () => localStorage.getItem("theme") === "dark",
    () => false
  );
  const [ebayConnected, setEbayConnected] = useState<boolean | null>(null);
  const [ebayStatusError, setEbayStatusError] = useState("");
  const [ebayResultOverride, setEbayResult] = useState<string | null>(null);
  const ebayResultFromUrl = useSyncExternalStore(
    (callback) => {
      window.addEventListener("popstate", callback);
      return () => window.removeEventListener("popstate", callback);
    },
    () => new URLSearchParams(window.location.search).get("ebay"),
    () => null
  );
  const ebayResult = ebayResultOverride ?? (
    isEbayOAuthResult(ebayResultFromUrl)
      ? EBAY_OAUTH_MESSAGES[ebayResultFromUrl]
      : ""
  );
  const [verifyingListings, setVerifyingListings] = useState(false);
  const [listingVerificationError, setListingVerificationError] = useState("");
  const [listingVerificationResults, setListingVerificationResults] = useState<ListingVerificationResult[]>([]);
  const [tokenRefreshNotice, setTokenRefreshNotice] = useState(false);
  const [noProductionMappings, setNoProductionMappings] = useState(false);
  const [sellerEnvironment, setSellerEnvironment] = useState<SellerEnvironment>("PRODUCTION");
  const [sellerSetupResponse, setSellerSetupResponse] = useState<SellerSetupResponse | null>(null);
  const [sellerSetupApiError, setSellerSetupApiError] = useState<{ error?: string; category?: "authorization" | "api"; status?: number; reauthorize?: boolean } | null>(null);
  const sellerSetup = ebayConnected ? sellerSetupResponse : null;
  const [sellerSelection, setSellerSelection] = useState<SellerSetupSelection>({});
  const [sellerSetupLoading, setSellerSetupLoading] = useState(false);
  const [sellerSetupSaving, setSellerSetupSaving] = useState(false);
  const [sellerSetupError, setSellerSetupError] = useState("");
  const [sellerSetupMessage, setSellerSetupMessage] = useState("");
  const [enablingBusinessPolicies, setEnablingBusinessPolicies] = useState(false);
  const [businessPolicyEnrollmentPending, setBusinessPolicyEnrollmentPending] = useState(false);
  const [sellerSetupMode, setSellerSetupMode] = useState<SellerSetupMode>({ fulfillment: "existing", payment: "existing", return: "existing", merchantLocationKey: "existing" });
  const [sellerSetupDraft, setSellerSetupDraft] = useState<SellerSetupDraft>({ fulfillmentName: "ListNexus shipping", serviceCode: "", freeShipping: true, shippingCost: "", handlingDays: 1, paymentName: "ListNexus payment", immediatePay: false, returnName: "ListNexus returns", accepted: true, returnDays: 30, payer: "BUYER", locationName: "ListNexus warehouse", postalCode: "", city: "", stateOrProvince: "" });
  const [sellerSetupReview, setSellerSetupReview] = useState(false);
  const [sellerSetupConsent, setSellerSetupConsent] = useState(false);
  const sellerOperationRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const refreshEbayStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/ebay/production/status", {
        cache: "no-store",
      });
      if (!response.ok) {
        setEbayStatusError("Could not load eBay connection status.");
        return null;
      }
      const status: { connected: boolean } = await response.json();
      setEbayStatusError("");
      setEbayConnected(status.connected);
      return status.connected;
    } catch {
      setEbayStatusError("Could not load eBay connection status.");
      return null;
    }
  }, []);

  const loadSellerSetup = useCallback(async (environment: SellerEnvironment) => {
    setSellerSetupLoading(true);
    setSellerSetupError("");
    setSellerSetupMessage("");
    try {
      const response = await fetch(`/api/ebay/seller-setup?environment=${environment}`, { cache: "no-store" });
      const payload = await response.json() as SellerSetupResponse & { error?: string };
      if (!response.ok) {
        const failure = payload as Partial<SellerSetupResponse> & { error?: string; category?: "authorization" | "api"; status?: number; reauthorize?: boolean };
        setSellerSetupApiError(failure);
        throw new Error(payload.error || "Could not load eBay seller setup.");
      }
      setSellerSetupApiError(null);
      setSellerSetupResponse(payload);
      if (payload.readiness.sellingPolicyManagement === true) setBusinessPolicyEnrollmentPending(false);
      const saved = payload.selected ?? {};
      const selection: SellerSetupSelection = {};
      if (payload.locations.some((location) => location.merchantLocationKey === saved.merchantLocationKey)) {
        selection.merchantLocationKey = saved.merchantLocationKey;
      } else if (payload.locations.length === 1) {
        selection.merchantLocationKey = payload.locations[0].merchantLocationKey;
      }
      for (const kind of ["payment", "fulfillment", "return"] as const) {
        const available = payload.policies[kind];
        const selected = saved[kind];
        if (selected && available.some((policy) => policy.id === selected)) selection[kind] = selected;
        else if (available.length === 1) selection[kind] = available[0].id;
      }
      setSellerSetupMode({
        fulfillment: payload.policies.fulfillment.length > 0 ? "existing" : "create",
        payment: payload.policies.payment.length > 0 ? "existing" : "create",
        return: payload.policies.return.length > 0 ? "existing" : "create",
        merchantLocationKey: payload.locations.length > 0 ? "existing" : "create",
      });
      setSellerSelection(selection);
      return payload;
    } catch (error) {
      setSellerSetupResponse(null);
      setSellerSetupError(error instanceof Error ? error.message : "Could not load eBay seller setup.");
      return null;
    } finally {
      setSellerSetupLoading(false);
    }
  }, []);

  useEffect(() => {
    if (ebayConnected) void Promise.resolve().then(() => loadSellerSetup(sellerEnvironment));
  }, [ebayConnected, sellerEnvironment, loadSellerSetup]);

  async function handleSaveSellerSetup() {
    setSellerSetupSaving(true);
    setSellerSetupError("");
    setSellerSetupMessage("");
    try {
      const response = await fetch("/api/ebay/seller-setup", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ environment: sellerEnvironment, selected: sellerSelection }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not save eBay seller defaults.");
      setSellerSetupMessage("Seller defaults saved for this eBay environment.");
      await loadSellerSetup(sellerEnvironment);
    } catch (error) {
      setSellerSetupError(error instanceof Error ? error.message : "Could not save eBay seller defaults.");
    } finally {
      setSellerSetupSaving(false);
    }
  }

  function buildSellerSetupPlan(operationKey: string) {
      const selected: SellerSetupSelection = {};
      if (sellerSetupMode.fulfillment === "existing" && sellerSelection.fulfillment) selected.fulfillment = sellerSelection.fulfillment;
      if (sellerSetupMode.payment === "existing" && sellerSelection.payment) selected.payment = sellerSelection.payment;
      if (sellerSetupMode.return === "existing" && sellerSelection.return) selected.return = sellerSelection.return;
      if (sellerSetupMode.merchantLocationKey === "existing" && sellerSelection.merchantLocationKey) selected.merchantLocationKey = sellerSelection.merchantLocationKey;
      const draft = sellerSetupDraft;
      const create = {
        ...(sellerSetupMode.fulfillment === "create" ? { fulfillment: { name: draft.fulfillmentName, serviceCode: draft.serviceCode, freeShipping: draft.freeShipping, ...(draft.freeShipping ? {} : { shippingCost: draft.shippingCost }), handlingDays: Number(draft.handlingDays) } } : {}),
        ...(sellerSetupMode.payment === "create" ? { payment: { name: draft.paymentName, immediatePay: draft.immediatePay } } : {}),
        ...(sellerSetupMode.return === "create" ? { returns: { name: draft.returnName, accepted: draft.accepted, returnDays: draft.returnDays, ...(draft.accepted ? { payer: draft.payer } : {}) } } : {}),
        ...(sellerSetupMode.merchantLocationKey === "create" ? { location: { name: draft.locationName, country: "US" as const, ...(draft.postalCode.trim() ? { postalCode: draft.postalCode.trim() } : { city: draft.city.trim(), stateOrProvince: draft.stateOrProvince.trim() }) } } : {}),
      };
      const fingerprint = JSON.stringify({ environment: sellerEnvironment, selected, create });
      if (sellerOperationRef.current?.fingerprint !== fingerprint) sellerOperationRef.current = { fingerprint, key: crypto.randomUUID() };
      return { environment: sellerEnvironment, operationKey: operationKey || sellerOperationRef.current.key, consent: true, selected, create };
    }

  async function handleCreateSellerSetup() {
      if (!sellerSetupConsent || sellerSetupSaving) return;
      setSellerSetupSaving(true);
      setSellerSetupError("");
      setSellerSetupMessage("");
      try {
        const response = await fetch("/api/ebay/seller-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(buildSellerSetupPlan("")) });
        const payload = await response.json() as { error?: string; selected?: SellerSetupSelection; created?: string[]; operationKey?: string };
        if (!response.ok) throw new Error(payload.error || "Could not complete eBay seller setup.");
        setSellerSetupMessage("eBay confirmed the setup. Refreshing the verified configurations.");
        const refreshed = await loadSellerSetup(sellerEnvironment);
        if (refreshed) setSellerSetupMessage("eBay configurations were verified and saved as your seller defaults.");
        setSellerSetupReview(false);
        setSellerSetupConsent(false);
      } catch (error) {
        setSellerSetupError(error instanceof Error ? error.message : "Could not complete eBay seller setup.");
      } finally {
        setSellerSetupSaving(false);
    }
  }

  async function handleEnableBusinessPolicies() {
    if (enablingBusinessPolicies || !window.confirm(`Enable eBay Business Policies for this ${sellerEnvironment.toLowerCase()} account?`)) return;
    setEnablingBusinessPolicies(true);
    setSellerSetupError("");
    setSellerSetupMessage("");
    try {
      const response = await fetch("/api/ebay/opt-in-policies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ environment: sellerEnvironment, confirmed: true }),
      });
      const payload = await response.json() as { error?: string; message?: string; pending?: boolean };
      if (!response.ok && response.status !== 202) {
        await loadSellerSetup(sellerEnvironment);
        throw new Error(payload.error || "Could not enable eBay Business Policies.");
      }
      const refreshedSetup = await loadSellerSetup(sellerEnvironment);
      if (response.status === 202 && refreshedSetup?.readiness.sellingPolicyManagement !== true) {
        setBusinessPolicyEnrollmentPending(true);
        setSellerSetupMessage(payload.message || "Enrollment is pending confirmation. Refresh seller setup before trying again.");
      } else {
        setBusinessPolicyEnrollmentPending(false);
        setSellerSetupMessage(payload.message || "Business Policies enrollment was confirmed by eBay.");
      }
    } catch (failure) {
      setSellerSetupError(failure instanceof Error ? failure.message : "Could not enable eBay Business Policies.");
      await loadSellerSetup(sellerEnvironment);
    } finally {
      setEnablingBusinessPolicies(false);
    }
  }

  const sellerChecklist = [
    { key: "merchantLocationKey", label: "Enabled ship-from inventory location" },
    { key: "fulfillment", label: "Shipping / fulfillment policy" },
    { key: "payment", label: "Payment policy" },
    { key: "return", label: "Return policy" },
  ];

  useEffect(() => {
    const supabase = createClient();

    async function loadUser() {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        router.push("/login");
        return;
      }

      const savedName =
        user.user_metadata?.display_name ??
        user.user_metadata?.full_name ??
        "";

      setNameInput(savedName);
      setEmail(user.email ?? "");
      setCheckingAuth(false);
    }

    loadUser();
  }, [router]);

  useEffect(() => {
    const timer = window.setTimeout(() => void refreshEbayStatus(), 0);
    return () => window.clearTimeout(timer);
  }, [refreshEbayStatus]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("popup") !== "1") return;

    const rawResult = params.get("ebay");
    const result = isEbayOAuthResult(rawResult) ? rawResult : "connection-failed";
    window.history.replaceState(window.history.state, "", "/settings");

    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(
        { type: EBAY_POPUP_MESSAGE_TYPE, result },
        window.location.origin
      );
    }
    window.close();
  }, []);

  async function handleVerifyProductionListings() {
    setVerifyingListings(true);
    setListingVerificationError("");
    setListingVerificationResults([]);
    setTokenRefreshNotice(false);
    setNoProductionMappings(false);
    try {
      const response = await fetch("/api/ebay/production/verify-listings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
      });
      const payload = await response.json() as {
        error?: string;
        results?: ListingVerificationResult[];
        tokenRefreshed?: boolean;
        noMappings?: boolean;
      };
      if (!response.ok) {
        setListingVerificationError(payload.error ?? "Could not verify eBay Production listings.");
        return;
      }
      setListingVerificationResults(payload.results ?? []);
      setTokenRefreshNotice(Boolean(payload.tokenRefreshed));
      setNoProductionMappings(Boolean(payload.noMappings));
    } catch {
      setListingVerificationError("Could not reach ListNexus to verify eBay Production listings. Please try again.");
    } finally {
      setVerifyingListings(false);
    }
  }

  function handleEbayConnection() {
    setEbayResult("");
    const popup = window.open(
      "about:blank",
      "listnexusEbayOAuth",
      "popup,width=640,height=760,resizable=yes,scrollbars=yes"
    );

    if (!popup) {
      const authWindow = window.open("/api/ebay/production/auth", "_self");
      if (!authWindow) setEbayResult("Could not open eBay authentication.");
      return;
    }

    let completed = false;
    let popupWatch: number | null = null;
    const stopWatching = () => {
      if (popupWatch !== null) window.clearInterval(popupWatch);
      window.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin || event.source !== popup) return;
      if (!event.data || typeof event.data !== "object") return;

      const data = event.data as { type?: unknown; result?: unknown };
      if (data.type !== EBAY_POPUP_MESSAGE_TYPE || !isEbayOAuthResult(data.result)) return;

      completed = true;
      stopWatching();
      setEbayResult(EBAY_OAUTH_MESSAGES[data.result]);
      popup.close();
      void refreshEbayStatus();
    };

    window.addEventListener("message", onMessage);
    popupWatch = window.setInterval(() => {
      if (!popup.closed) return;
      if (popupWatch !== null) window.clearInterval(popupWatch);
      popupWatch = null;

      window.setTimeout(() => {
        if (completed) return;
        window.removeEventListener("message", onMessage);
        void refreshEbayStatus().then((connected) => {
          if (connected) {
            setEbayResult(EBAY_OAUTH_MESSAGES.connected);
          } else {
            setEbayResult(EBAY_OAUTH_MESSAGES["popup-cancelled"]);
          }
        });
      }, 1000);
    }, 500);

    popup.location.href = "/api/ebay/production/auth?popup=1";
  }

  async function handleSaveName() {
    const trimmedName = nameInput.trim();

    if (!trimmedName) {
      return;
    }

    const supabase = createClient();

    const { error } = await supabase.auth.updateUser({
      data: {
        display_name: trimmedName,
      },
    });

    if (error) {
      console.error("Failed to update display name:", error);
      setMessage("Could not update display name.");
      return;
    }

    setMessage("Display name updated.");
  }

  function handleDarkMode(enabled: boolean) {
    if (enabled) {
      document.documentElement.classList.add("dark");
      localStorage.setItem("theme", "dark");
    } else {
      document.documentElement.classList.remove("dark");
      localStorage.setItem("theme", "light");
    }
    window.dispatchEvent(new Event("listnexus-theme-change"));
  }

  if (checkingAuth) {
    return (
      <main className="min-h-screen bg-gray-50 dark:bg-gray-950 flex items-center justify-center">
        <p className="text-gray-600 dark:text-gray-400">Loading...</p>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <header className="border-b bg-white dark:border-gray-700 dark:bg-gray-900">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <Link className="text-xl font-bold text-blue-600" href="/">
            ListNexus
          </Link>

          <nav className="flex items-center gap-5 text-sm font-medium">
            <AuthNav />
          </nav>
        </div>
      </header>

      <div className="mx-auto max-w-3xl px-6 py-10">
        <h1 className="text-3xl font-bold">Settings</h1>

        <p className="mt-2 text-gray-600 dark:text-gray-400">
          Manage your ListNexus account settings.
        </p>

        <section className="mt-8 rounded-xl border bg-white p-6 shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <h2 className="text-xl font-semibold">Profile</h2>

          <div className="mt-6">
            <label
              htmlFor="displayName"
              className="mb-2 block text-sm font-medium"
            >
              Display Name
            </label>

            <div className="flex gap-2">
              <input
                id="displayName"
                type="text"
                value={nameInput}
                onChange={(event) => setNameInput(event.target.value)}
                className="flex-1 rounded-lg border px-4 py-2 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
              />

              <button
                type="button"
                onClick={handleSaveName}
                className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700"
              >
                Save
              </button>
            </div>
          </div>

          <div className="mt-6">
            <label className="mb-2 block text-sm font-medium">
              Email
            </label>

            <input
              type="email"
              value={email}
              readOnly
              className="w-full rounded-lg border bg-gray-100 px-4 py-2 text-gray-600 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300"
            />
          </div>

          {message && (
            <p className="mt-4 text-sm text-green-700 dark:text-green-300">
              {message}
            </p>
          )}
        </section>

        <section className="mt-6 rounded-xl border bg-white p-6 shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <h2 className="text-xl font-semibold">
            Connected Marketplaces
          </h2>

          <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
            Connect marketplace accounts to publish and manage listings through ListNexus.
          </p>

          <div className="mt-6 space-y-4">
            <div className="flex items-center justify-between rounded-lg border p-4 dark:border-gray-700">
              <div>
                <p className="font-semibold">
                  eBay
                </p>

                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {ebayConnected === null
                    ? "Checking eBay connection..."
                    : ebayConnected
                      ? "Your eBay Production account is connected."
                      : "Connect your eBay seller account to ListNexus."}
                </p>
                {ebayStatusError && (
                  <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
                    {ebayStatusError}
                  </p>
                )}
                {ebayResult && (
                  <p
                    role="status"
                    className={`mt-1 text-sm ${ebayResult.startsWith("Your eBay") ? "text-green-700 dark:text-green-300" : "text-amber-700 dark:text-amber-300"}`}
                  >
                    {ebayResult}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleEbayConnection}
                className="inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700"
              >
                {ebayConnected ? "Reconnect eBay" : "Connect eBay"}
              </button>
            </div>

            {ebayConnected && (
              <div className="rounded-lg border p-4 dark:border-gray-700">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-semibold">Production listing verification</p>
                    <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                      Checks saved Production offers with eBay. If the access token is expired, verification refreshes and saves a token through OAuth. This does not publish, revise, end, or delete listings.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleVerifyProductionListings}
                    disabled={verifyingListings}
                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {verifyingListings ? "Verifying..." : "Verify Production listings"}
                  </button>
                </div>

                {listingVerificationError && (
                  <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
                    {listingVerificationError}
                  </p>
                )}
                {tokenRefreshNotice && (
                  <p role="status" className="mt-3 text-sm text-gray-600 dark:text-gray-400">
                    If the saved access token was expired, ListNexus refreshed and saved it through the existing eBay OAuth flow. This changes connection credentials only, not marketplace listings.
                  </p>
                )}
                {noProductionMappings && !listingVerificationError && !verifyingListings && (
                  <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">No eBay Production listing mappings were found.</p>
                )}
                {listingVerificationResults.length > 0 && (
                  <ul className="mt-3 space-y-2">
                    {listingVerificationResults.map((result) => {
                      const stateLabel = result.result === "confirmed-active"
                        ? "Confirmed active"
                        : result.result === "ended-inactive"
                          ? "Ended / inactive"
                          : "Unable to verify";
                      const stateClass = result.result === "confirmed-active"
                        ? "text-green-700 dark:text-green-300"
                        : result.result === "ended-inactive"
                          ? "text-amber-700 dark:text-amber-300"
                          : "text-red-700 dark:text-red-300";
                      return (
                        <li key={result.mappingId} className="rounded-md bg-gray-50 p-3 text-sm dark:bg-gray-800">
                          <p className="font-medium">{result.title}{result.sku ? ` (SKU ${result.sku})` : ""}: <span className={stateClass}>{stateLabel}</span></p>
                          <p className="mt-1 text-gray-600 dark:text-gray-300">{result.message}</p>
                          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                            Listing {result.listingId ?? "unavailable"} · eBay status {result.ebayStatus ?? "not returned"} · saved status {result.storedStatus}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            <div className="rounded-lg border p-4 dark:border-gray-700">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="font-semibold">eBay Seller Setup</h3>
                  <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                    Select existing eBay policies and inventory locations, or review and create missing configurations here.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadSellerSetup(sellerEnvironment)}
                  disabled={!ebayConnected || sellerSetupLoading}
                  className="rounded-lg border px-3 py-2 text-sm font-semibold hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-800"
                >
                  {sellerSetupLoading ? "Refreshing..." : "Refresh eBay lists"}
                </button>
              </div>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="seller-environment" className="mb-1 block text-sm font-medium">Connected eBay account / environment</label>
                  <select
                    id="seller-environment"
                    value={sellerEnvironment}
                    onChange={(event) => setSellerEnvironment(event.target.value as SellerEnvironment)}
                    className="w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="PRODUCTION">Production</option>
                    <option value="SANDBOX">Sandbox</option>
                  </select>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Marketplace: {sellerSetup?.marketplaceId ?? "EBAY_US"}. Defaults are saved separately for each environment.</p>
                </div>
                <div className="flex items-end">
                  <a
                    href="https://www.ebay.com/sh/ovw"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
                  >
                    Open eBay Seller Hub setup
                  </a>
                </div>
              </div>

              {!ebayConnected && (
                <p className="mt-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  Connect your eBay Production account above to load seller locations and policies. You can still create products, upload images, and prepare AI drafts without completing this setup.
                </p>
              )}
              {sellerSetupLoading && <p className="mt-4 text-sm text-gray-600 dark:text-gray-400">Loading eBay locations and business policies...</p>}
              {sellerSetupError && <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">{sellerSetupError}</p>}
              {!sellerSetup && sellerSetupApiError?.reauthorize && <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">eBay denied access (HTTP {sellerSetupApiError.status ?? "?"}). Reconnect eBay Production to grant the requested sell.account and sell.inventory permissions.</p>}

              {sellerSetup && (
                <>
                  <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                    <h4 className="font-semibold">Create or reuse seller configurations</h4>
                    <p className="mt-1">Production submission is restricted to authorized pilot accounts. Sandbox submission remains server-gated until operation tracking and Sandbox validation are enabled. Existing configurations can still be selected and saved.</p>
                  </div>
                  <div className="mt-4 rounded-lg border p-4 dark:border-gray-700">
                    <h4 className="font-semibold">Account readiness</h4>
                    <ul className="mt-2 space-y-1 text-sm">
                      <li>{sellerSetup.readiness.sellerRegistrationCompleted === true ? "✓" : sellerSetup.readiness.sellerRegistrationCompleted === false ? "○" : "?"} Seller registration: {sellerSetup.readiness.sellerRegistrationCompleted === true ? "complete" : sellerSetup.readiness.sellerRegistrationCompleted === false ? "required in Seller Hub" : "could not verify"}</li>
                      <li>{sellerSetup.readiness.sellingPolicyManagement === true ? "✓" : sellerSetup.readiness.sellingPolicyManagement === false ? "○" : "?"} Selling Policy Management: {sellerSetup.readiness.sellingPolicyManagement === true ? "enrolled" : sellerSetup.readiness.sellingPolicyManagement === false ? "not enrolled" : "could not verify"}</li>
                      <li>{sellerSetup.readiness.scopes.account ? "✓" : "○"} sell.account access: {sellerSetup.readiness.scopes.account ? "at least one account call succeeded; see individual results below" : "unverified"}</li>
                      <li>{sellerSetup.readiness.scopes.inventory ? "✓" : "○"} sell.inventory access: {sellerSetup.readiness.scopes.inventory ? "location API call succeeded" : "unverified"}</li>
                    </ul>
                    {sellerSetup.readiness.missingPolicies.map((kind) => <p key={kind} className="mt-2 text-sm text-amber-700 dark:text-amber-300">No {kind} policies exist on this eBay account. This is different from an authorization failure; select “Create new” below to configure one in ListNexus.</p>)}
                    {Object.entries(sellerSetup.readiness.errors).map(([operation, details]) => details && <div key={operation} role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-300"><p>{operation}: {details.category === "authorization" ? `eBay authorization failed (HTTP ${details.status})` : `eBay API error (HTTP ${details.status})`}: {details.message}{details.details.length ? ` (eBay error ID${details.details.length === 1 ? "" : "s"} ${details.details.map((item) => item.errorId ?? "unknown").join(", ")})` : details.errorCodes.length ? ` (eBay error code${details.errorCodes.length === 1 ? "" : "s"} ${details.errorCodes.join(", ")})` : ""}. {details.category === "authorization" ? "Reconnect eBay to renew the required access." : "Retry or check this operation in Seller Setup."}</p>{details.details.map((detail, index) => <p key={`${operation}-${index}`} className="mt-1">{detail.domain ? `${detail.domain}: ` : ""}{detail.longMessage ?? detail.message}</p>)}</div>)}
                    {sellerSetup.readiness.sellerRegistrationCompleted === false && <a href="https://www.ebay.com/sh/ovw" target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-sm font-medium text-blue-600 hover:underline dark:text-blue-400">Complete seller registration in eBay Seller Hub</a>}
                    {sellerSetup.readiness.sellingPolicyManagement === false && sellerSetup.readiness.sellerRegistrationCompleted === true && <div className="mt-3 rounded-md border border-amber-300 p-3 dark:border-amber-800"><p>Business Policies are not enabled. You can enroll here or complete setup on eBay.</p><div className="mt-2 flex flex-wrap items-center gap-3"><button type="button" onClick={() => void handleEnableBusinessPolicies()} disabled={enablingBusinessPolicies || businessPolicyEnrollmentPending || sellerSetupLoading} className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">{enablingBusinessPolicies ? "Checking enrollment..." : businessPolicyEnrollmentPending ? "Enrollment pending; refresh to check" : "Enable Business Policies"}</button><a href="https://www.ebay.com/bp/manage" target="_blank" rel="noopener noreferrer" className="font-medium text-blue-600 hover:underline dark:text-blue-400">Open eBay Business Policies</a></div><p className="mt-2 text-xs">You will be asked to confirm before the eBay account is changed. Enrollment is reported only after eBay confirms it.</p></div>}
                    {Object.values(sellerSetup.readiness.errors).some((details) => details?.category === "authorization") && <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">Some eBay access is unauthorized. Disconnect/reconnect eBay to request the required account and inventory permissions.</p>}
                  </div>
                  <div className="mt-4 rounded-lg border p-4 dark:border-gray-700">
                    <h4 className="font-semibold">Payment &amp; Payout Setup</h4>
                    <p className="mt-2 text-sm">Seller registration: {sellerSetup.readiness.sellerRegistrationCompleted === true ? "complete" : sellerSetup.readiness.sellerRegistrationCompleted === false ? "incomplete — complete registration with eBay" : "could not be verified"}</p>
                    <p className="mt-1 text-sm">Payout onboarding: eBay no longer provides an applicable seller-specific onboarding status through the former onboarding API, so ListNexus cannot verify payout status. Check or complete payouts securely in eBay.</p>
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <a href="https://www.ebay.com/sh/fin" target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400">Manage payouts on eBay</a>
                      <button type="button" onClick={() => void loadSellerSetup(sellerEnvironment)} disabled={!ebayConnected || sellerSetupLoading} className="rounded-md border px-3 py-2 text-sm font-semibold disabled:opacity-50 dark:border-gray-600">{sellerSetupLoading ? "Verifying..." : "Refresh seller status"}</button>
                    </div>
                    <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">ListNexus does not collect or store bank, card, or identity information.</p>
                  </div>
                  <div className="mt-4 space-y-4">
                    <div>
                      <label htmlFor="seller-location" className="mb-1 block text-sm font-medium">Ship-from inventory location</label>
                      <div className="mb-2 flex gap-4 text-sm"><label><input type="radio" name="location-mode" checked={sellerSetupMode.merchantLocationKey === "existing"} onChange={() => setSellerSetupMode((mode) => ({ ...mode, merchantLocationKey: "existing" }))} /> Use existing</label><label><input type="radio" name="location-mode" checked={sellerSetupMode.merchantLocationKey === "create"} onChange={() => setSellerSetupMode((mode) => ({ ...mode, merchantLocationKey: "create" }))} /> Create new</label></div>
                      {sellerSetupMode.merchantLocationKey === "existing" ? <select
                        id="seller-location"
                        value={sellerSelection.merchantLocationKey ?? ""}
                        onChange={(event) => setSellerSelection((current) => ({ ...current, merchantLocationKey: event.target.value }))}
                        className="w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"
                      >
                        <option value="">Select an enabled location</option>
                        {sellerSetup.locations.map((location) => (
                          <option key={location.merchantLocationKey} value={location.merchantLocationKey}>{location.name}</option>
                        ))}
                      </select> : <div className="grid gap-2 sm:grid-cols-2">
                        <label className="text-sm">Location name<input value={sellerSetupDraft.locationName} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, locationName: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label>
                        <label className="text-sm">US postal code (or enter city and state below)<input value={sellerSetupDraft.postalCode} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, postalCode: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label>
                        {!sellerSetupDraft.postalCode.trim() && <><label className="text-sm">City<input value={sellerSetupDraft.city} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, city: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label><label className="text-sm">State / province<input value={sellerSetupDraft.stateOrProvince} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, stateOrProvince: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label></>}
                      </div>}
                      {sellerSetup.readiness.errors.locations && <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">Request failed (HTTP {sellerSetup.readiness.errors.locations.status}{sellerSetup.readiness.errors.locations.errorCodes.length ? `; eBay error code${sellerSetup.readiness.errors.locations.errorCodes.length === 1 ? "" : "s"} ${sellerSetup.readiness.errors.locations.errorCodes.join(", ")}` : ""}): {sellerSetup.readiness.errors.locations.message}. {sellerSetup.readiness.errors.locations.category === "authorization" ? "Reconnect eBay to renew access." : "Use Refresh eBay lists to retry."}</p>}
                      {!sellerSetup.readiness.errors.locations && sellerSetup.locations.length === 0 && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">No enabled location is available. Select “Create new” to configure a validated US shipping location in ListNexus.</p>}
                    </div>

                    {(["fulfillment", "payment", "return"] as const).map((kind) => {
                      const label = kind === "fulfillment" ? "Default shipping / fulfillment policy" : `${kind[0].toUpperCase()}${kind.slice(1)} policy`;
                      const mode = sellerSetupMode[kind];
                      return (
                        <div key={kind}>
                          <label htmlFor={`seller-policy-${kind}`} className="mb-1 block text-sm font-medium">{label}</label>
                          <div className="mb-2 flex gap-4 text-sm"><label><input type="radio" name={`${kind}-mode`} checked={mode === "existing"} onChange={() => setSellerSetupMode((current) => ({ ...current, [kind]: "existing" }))} /> Use existing</label><label><input type="radio" name={`${kind}-mode`} checked={mode === "create"} onChange={() => setSellerSetupMode((current) => ({ ...current, [kind]: "create" }))} /> Create new</label></div>
                          {mode === "existing" ? <select
                            id={`seller-policy-${kind}`}
                            value={sellerSelection[kind] ?? ""}
                            onChange={(event) => setSellerSelection((current) => ({ ...current, [kind]: event.target.value }))}
                            className="w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"
                          >
                            <option value="">Select a policy</option>
                            {sellerSetup.policies[kind].map((policy) => <option key={policy.id} value={policy.id}>{policy.name}</option>)}
                          </select> : kind === "fulfillment" ? <div className="grid gap-2 sm:grid-cols-2"><label className="text-sm">Policy name<input value={sellerSetupDraft.fulfillmentName} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, fulfillmentName: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label><div><label className="text-sm">Shipping service<select value={sellerSetupDraft.serviceCode} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, serviceCode: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"><option value="">Select an eBay-supported service</option>{sellerSetup.shippingServices.map((service) => <option key={`${service.carrierCode}-${service.serviceCode}`} value={service.serviceCode}>{service.carrierCode} — {service.description}</option>)}</select></label>{sellerSetup.shippingServicesError ? <div><p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{sellerSetup.shippingServicesError}</p><button type="button" onClick={() => void loadSellerSetup(sellerEnvironment)} disabled={sellerSetupLoading} className="mt-1 text-xs font-semibold text-blue-600 underline disabled:opacity-50 dark:text-blue-400">{sellerSetupLoading ? "Retrying..." : "Retry loading services"}</button></div> : sellerSetup.shippingServices.length === 0 ? <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">eBay returned no supported domestic flat-rate shipping services for this marketplace.</p> : null}</div><label className="text-sm">Shipping method<select value={sellerSetupDraft.freeShipping ? "free" : "paid"} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, freeShipping: event.target.value === "free" }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"><option value="free">Free shipping</option><option value="paid">Customer pays flat rate</option></select></label>{!sellerSetupDraft.freeShipping && <label className="text-sm">Shipping cost (USD)<input type="number" min="0.01" step="0.01" value={sellerSetupDraft.shippingCost} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, shippingCost: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label>}<label className="text-sm">Handling time (days)<input type="number" min="0" max="30" step="1" value={sellerSetupDraft.handlingDays} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, handlingDays: Number(event.target.value) }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label></div> : kind === "payment" ? <div className="grid gap-2 sm:grid-cols-2"><label className="text-sm">Policy name<input value={sellerSetupDraft.paymentName} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, paymentName: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={sellerSetupDraft.immediatePay} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, immediatePay: event.target.checked }))} /> Require immediate payment when supported</label><p className="text-xs text-gray-500 dark:text-gray-400 sm:col-span-2">Payment processing is handled by eBay. Do not enter payment or banking details here.</p></div> : <div className="grid gap-2 sm:grid-cols-2"><label className="text-sm">Policy name<input value={sellerSetupDraft.returnName} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, returnName: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800" /></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={sellerSetupDraft.accepted} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, accepted: event.target.checked }))} /> Accept voluntary returns</label>{sellerSetupDraft.accepted && <><label className="text-sm">Return period<select value={sellerSetupDraft.returnDays} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, returnDays: Number(event.target.value) as 30 | 60 }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"><option value={30}>30 days</option><option value={60}>60 days</option></select></label><label className="text-sm">Return shipping paid by<select value={sellerSetupDraft.payer} onChange={(event) => setSellerSetupDraft((draft) => ({ ...draft, payer: event.target.value as "BUYER" | "SELLER" }))} className="mt-1 w-full rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800"><option value="BUYER">Buyer</option><option value="SELLER">Seller</option></select></label></>}</div>}
                          {sellerSetup.readiness.errors[kind] && <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">Request failed (HTTP {sellerSetup.readiness.errors[kind]?.status}{sellerSetup.readiness.errors[kind]?.errorCodes.length ? `; eBay error code${sellerSetup.readiness.errors[kind]?.errorCodes.length === 1 ? "" : "s"} ${sellerSetup.readiness.errors[kind]?.errorCodes.join(", ")}` : ""}): {sellerSetup.readiness.errors[kind]?.message}. {sellerSetup.readiness.errors[kind]?.category === "authorization" ? "Reconnect eBay to renew access." : "Use Refresh eBay lists to retry."}</p>}
                          {!sellerSetup.readiness.errors[kind] && sellerSetup.readiness.missingPolicies.includes(kind) && sellerSetup.policies[kind].length === 0 && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">No {kind} policy exists. Choose “Create new” above to configure it in ListNexus.</p>}
                        </div>
                      );
                    })}
                  </div>

                  <div className="mt-5 rounded-lg border p-4 dark:border-gray-700">
                    <h4 className="font-semibold">Review &amp; create my policies</h4>
                    <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">Review all selected and proposed settings before any request is submitted. Existing configurations are reused and never overwritten.</p>
                    {!sellerSetupReview ? <button type="button" onClick={() => { setSellerSetupConsent(false); setSellerSetupReview(true); }} disabled={sellerSetupLoading || sellerSetupSaving} className="mt-3 rounded-lg border px-4 py-2 text-sm font-semibold hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-800">Review setup</button> : <>
                      <ul className="mt-3 space-y-1 text-sm">
                        <li>Shipping: {sellerSetupMode.fulfillment === "existing" ? sellerSetup.policies.fulfillment.find((policy) => policy.id === sellerSelection.fulfillment)?.name ?? "Select an existing policy" : `${sellerSetupDraft.fulfillmentName}; ${sellerSetupDraft.freeShipping ? "free" : `USD ${sellerSetupDraft.shippingCost}`}; ${sellerSetup.shippingServices.find((service) => service.serviceCode === sellerSetupDraft.serviceCode)?.description ?? "select a supported service"}; ${sellerSetupDraft.handlingDays} handling days`}</li>
                        <li>Payment: {sellerSetupMode.payment === "existing" ? sellerSetup.policies.payment.find((policy) => policy.id === sellerSelection.payment)?.name ?? "Select an existing policy" : `${sellerSetupDraft.paymentName}; immediate payment ${sellerSetupDraft.immediatePay ? "required when supported" : "not required"}; payments handled through eBay`}</li>
                        <li>Returns: {sellerSetupMode.return === "existing" ? sellerSetup.policies.return.find((policy) => policy.id === sellerSelection.return)?.name ?? "Select an existing policy" : `${sellerSetupDraft.returnName}; ${sellerSetupDraft.accepted ? `${sellerSetupDraft.returnDays} days, shipping paid by ${sellerSetupDraft.payer.toLowerCase()}` : "voluntary returns not accepted"}`}</li>
                        <li>Location: {sellerSetupMode.merchantLocationKey === "existing" ? sellerSetup.locations.find((location) => location.merchantLocationKey === sellerSelection.merchantLocationKey)?.name ?? "Select an enabled location" : `${sellerSetupDraft.locationName}; ${sellerSetupDraft.postalCode.trim() || `${sellerSetupDraft.city}, ${sellerSetupDraft.stateOrProvince}`} (US)`}</li>
                      </ul>
                      {sellerEnvironment === "SANDBOX" && sellerSetup.readiness.sellerRegistrationCompleted !== true && <p role="alert" className="mt-2 text-sm text-amber-700 dark:text-amber-300">eBay has not confirmed completed seller registration. Setup submission will be blocked until registration is confirmed; complete required account steps in Seller Hub.</p>}
                      {sellerEnvironment === "SANDBOX" && sellerSetup.readiness.sellingPolicyManagement !== true && <p role="alert" className="mt-2 text-sm text-amber-700 dark:text-amber-300">Business Policies enrollment must be confirmed before policy creation. Enable enrollment above, then refresh.</p>}
                      <label className="mt-3 flex items-start gap-2 text-sm"><input type="checkbox" checked={sellerSetupConsent} onChange={(event) => setSellerSetupConsent(event.target.checked)} /><span>I authorize ListNexus to create only the new {sellerEnvironment === "PRODUCTION" ? "Production" : "Sandbox"} configurations shown above. I understand no existing policy will be changed.</span></label>
                      <div className="mt-3 flex flex-wrap gap-3"><button type="button" onClick={() => void handleCreateSellerSetup()} disabled={!sellerSetupConsent || sellerSetupSaving || (sellerEnvironment === "PRODUCTION" && !sellerSetup.productionMutationsEnabled)} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{sellerSetupSaving ? "Verifying setup..." : `Confirm & create ${sellerEnvironment === "PRODUCTION" ? "Production" : "Sandbox"} setup`}</button><button type="button" onClick={() => { setSellerSetupReview(false); setSellerSetupConsent(false); }} disabled={sellerSetupSaving} className="rounded-lg border px-4 py-2 text-sm font-semibold dark:border-gray-600">Edit settings</button></div>
                      {sellerEnvironment === "PRODUCTION" && !sellerSetup.productionMutationsEnabled && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">Production creation is disabled for this account. You can review the configuration, but it cannot be submitted.</p>}
                    </>}
                  </div>

                  <div className="mt-5 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
                    <h4 className="font-semibold">eBay publishing checklist — {sellerEnvironment === "PRODUCTION" ? "Production" : "Sandbox"}</h4>
                    <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                      {sellerChecklist.map((item) => {
                        const complete = item.key === "merchantLocationKey"
                          ? sellerSetup.locations.some((location) => location.merchantLocationKey === sellerSelection.merchantLocationKey)
                          : sellerSetup.policies[item.key as SellerPolicyKind].some((policy) => policy.id === sellerSelection[item.key as SellerPolicyKind]);
                        return <li key={item.key} className={`text-sm ${complete ? "text-green-700 dark:text-green-300" : "text-amber-700 dark:text-amber-300"}`}>{complete ? "✓" : "○"} {item.label}</li>;
                      })}
                    </ul>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={handleSaveSellerSetup}
                      disabled={sellerSetupSaving || sellerSetupLoading}
                      className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {sellerSetupSaving ? "Saving..." : "Save seller defaults"}
                    </button>
                    {sellerSetupMessage && <p role="status" className="text-sm text-green-700 dark:text-green-300">{sellerSetupMessage}</p>}
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center justify-between rounded-lg border p-4 dark:border-gray-700">
              <div>
                <p className="font-semibold">
                  Bonanza
                </p>

                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Marketplace integration is being developed.
                </p>
              </div>

              <span className="rounded-full bg-yellow-100 px-3 py-1 text-sm font-semibold text-yellow-800 dark:bg-yellow-950 dark:text-yellow-300">
                Coming Soon
              </span>
            </div>
          </div>
        </section>

        <section className="mt-6 rounded-xl border bg-white p-6 shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <h2 className="text-xl font-semibold">Security</h2>

          <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
            ListNexus uses secure authentication and does not store marketplace
            passwords. Marketplace accounts are connected through authorized
            account access.
          </p>

          <Link
            href="/login/forgot-password"
            className="mt-4 inline-block text-blue-600 hover:underline"
          >
            Change Password
          </Link>
        </section>

        <section className="mt-6 rounded-xl border bg-white p-6 shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <h2 className="text-xl font-semibold dark:text-gray-100">
            Appearance
          </h2>

          <div className="mt-4 flex items-center justify-between">
            <div>
              <p className="font-medium dark:text-gray-100">
                Dark Mode
              </p>

              <p className="text-sm text-gray-600 dark:text-gray-400">
                Use a darker theme for ListNexus.
              </p>
            </div>

            <input
              type="checkbox"
              checked={darkMode}
              onChange={(event) =>
                handleDarkMode(event.target.checked)
              }
              className="h-5 w-5"
            />
          </div>
        </section>
      </div>
    </main>
  );
}