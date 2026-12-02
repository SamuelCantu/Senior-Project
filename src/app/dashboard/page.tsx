"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import AuthNav from "@/components/AuthNav";

export default function DashboardPage() {
  const router = useRouter();
  const [displayName, setDisplayName] = useState("");
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);

  // Counts from the signed-in user's central ListNexus records.
  const [activeListings, setActiveListings] = useState(0);
  const [drafts, setDrafts] = useState(0);
  const [inventoryItems, setInventoryItems] = useState(0);
  const [lowStockItems, setLowStockItems] = useState(0);
  const [outOfStockItems, setOutOfStockItems] = useState(0);
  const [inventoryError, setInventoryError] = useState("");
  const [setupProductCount, setSetupProductCount] = useState(0);
  const [setupImageProductCount, setSetupImageProductCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();

    async function loadUserAndStats() {
      try {
        const {
          data: { user },
          error: authError,
        } = await supabase.auth.getUser();

        if (cancelled) return;
        if (authError || !user) {
          router.replace("/login");
          return;
        }

        setAuthenticated(true);
        
        const savedName =
          user.user_metadata?.first_name ||
          user.user_metadata?.display_name ||
          user.user_metadata?.full_name ||
          user.user_metadata?.name ||
          user.email?.split("@")[0] ||
          "there";

        setDisplayName(String(savedName).trim().split(/\s+/)[0]);


        const [draftCountResult, productsResult, classificationResponse] = await Promise.all([
          supabase
            .from("listing_drafts")
            .select("*", { count: "exact", head: true })
            .eq("user_id", user.id),
          supabase
            .from("products")
            .select("id, quantity, product_images(id)")
            .eq("user_id", user.id),
          fetch("/api/inventory/classification", { cache: "no-store" }).catch((error: unknown) => {
            console.error("Dashboard inventory classification request failed:", error);
            return null;
          }),
        ]);

        if (cancelled) return;

        let classificationData = null;
        if (classificationResponse) {
          try {
            classificationData = await classificationResponse.json();
          } catch (error) {
            console.error("Dashboard inventory classification response was invalid:", error);
          }
        }

        if (draftCountResult.error) {
          console.error("Could not count listing drafts:", draftCountResult.error);
        }
        if (productsResult.error) {
          console.error("Could not load products for active listings:", productsResult.error);
          setSetupProductCount(0);
          setSetupImageProductCount(0);
          setInventoryError("Could not load your inventory counts. Refresh the page to try again.");
        }
        if (!classificationResponse?.ok || !classificationData?.classifications) {
          console.error("Could not determine dashboard inventory classifications:", classificationData?.error);
          setInventoryError("We couldn't load eBay Production listing status. Your inventory is unchanged. Refresh the page to try again.");
        }
        setDrafts(draftCountResult.count ?? 0);

        const userProducts = productsResult.data ?? [];
        setSetupProductCount(userProducts.length);
        setSetupImageProductCount(userProducts.filter((product) => product.product_images.length > 0).length);
        setInventoryItems(userProducts.length);
        if (classificationResponse?.ok && classificationData?.classifications && !cancelled) {
          const activeProducts = userProducts.filter(
            (product) => classificationData.classifications[product.id] === "active-production"
          );
          setActiveListings(classificationData.activeListingCount ?? activeProducts.length);
          setInventoryItems(activeProducts.length);
          setLowStockItems(activeProducts.filter((product) => product.quantity >= 1 && product.quantity <= 3).length);
          setOutOfStockItems(activeProducts.filter((product) => product.quantity === 0).length);
        } else {
          setInventoryItems(0);
          setLowStockItems(0);
          setOutOfStockItems(0);
          setActiveListings(0);
        }
      } catch (err) {
        console.error("Could not load dashboard user:", err);
        if (!cancelled) router.replace("/login");
      } finally {
        if (!cancelled) setCheckingAuth(false);
      }
    }

    void loadUserAndStats();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const overview = [
    { label: "Active listings", value: String(activeListings), href: "/dashboard/listings", linkText: "View active listings" },
    { label: "Drafts", value: String(drafts), href: "/dashboard/drafts", linkText: "View drafts" },
    { label: "Production-active products", value: String(inventoryItems), href: "/dashboard/inventory?view=active", linkText: "Manage active inventory" },
  ];

  if (checkingAuth || !authenticated) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-gray-50 dark:bg-gray-950">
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
            <Link className="text-blue-700 dark:text-blue-400" href="/settings">
              Settings
            </Link>
            <AuthNav showDashboard={false} />
          </nav>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-10">
        <section className="mb-8">
          <div className="mb-2 text-3xl font-bold">
            <span className="text-blue-600">Hello {displayName},</span>
          </div>
          <h1 className="text-3xl font-bold">ListNexus Station</h1>
          <p className="mt-2 text-gray-600 dark:text-gray-400">
            Keep track of your listings here!
          </p>
        </section>

        {(setupProductCount === 0 || setupImageProductCount === 0 || drafts === 0) && (
          <section className="mb-8 rounded-[14px] border border-blue-200 bg-blue-50 p-5 dark:border-blue-900 dark:bg-blue-950" aria-labelledby="getting-started-title">
            <h2 id="getting-started-title" className="text-xl font-semibold">Getting started</h2>
            <p className="mt-1 text-sm text-gray-700 dark:text-gray-300">Only product details and at least one photo are needed to generate an AI draft. Marketplace connection and shipping details are only needed if you choose to publish.</p>
            <ol className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
              <li className="rounded-lg bg-white p-3 dark:bg-gray-900"><span className="font-semibold">{setupProductCount > 0 ? "✓" : "1."} Create a product</span><p className="mt-1 text-gray-600 dark:text-gray-400">Title, price, quantity, and one photo.</p>{setupProductCount === 0 && <Link className="mt-2 inline-block font-semibold text-blue-600 hover:underline dark:text-blue-400" href="/products/new">Add your first product</Link>}</li>
              <li className="rounded-lg bg-white p-3 dark:bg-gray-900"><span className="font-semibold">{setupImageProductCount > 0 ? "✓" : "2."} Add a photo</span><p className="mt-1 text-gray-600 dark:text-gray-400">AI requires at least one saved product image.</p></li>
              <li className="rounded-lg bg-white p-3 dark:bg-gray-900"><span className="font-semibold">{drafts > 0 ? "✓" : "3."} Generate a draft</span><p className="mt-1 text-gray-600 dark:text-gray-400">Review AI content before any marketplace submission.</p>{setupImageProductCount > 0 && drafts === 0 && <Link className="mt-2 inline-block font-semibold text-blue-600 hover:underline dark:text-blue-400" href="/ai">Open AI listing</Link>}</li>
            </ol>
          </section>
        )}

        <div className="flex flex-col gap-8 lg:flex-row">
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(220px,1fr)]">
            <section className="rounded-[14px] border border-[#2e2e2e] bg-[#f5f5f5] p-5 dark:border-gray-700 dark:bg-gray-900">
              <div className="mb-4 border-b pb-4 dark:border-gray-700">
                <h2 className="text-xl font-semibold">Inventory Health</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                    Production-active eBay inventory only
                </p>
              </div>
              {inventoryError ? (
                <p role="alert" className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
                  {inventoryError} Refresh the page to try again.
                </p>
              ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Link href="/dashboard/inventory?view=active" className="rounded-xl border border-blue-200 bg-blue-100 p-4 text-blue-950 transition hover:bg-blue-200 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100 dark:hover:bg-blue-900">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-semibold">Active Products</span>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-6 w-6"><path strokeLinecap="round" strokeLinejoin="round" d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path strokeLinecap="round" strokeLinejoin="round" d="m4.3 7.6 7.7 4.3 7.7-4.3M12 12v9M8 5.2l8 4.5"/></svg>
                  </div>
                  <p className="mt-3 text-3xl font-bold">{inventoryItems}</p>
                  <span className="mt-2 inline-block text-sm font-medium underline underline-offset-2">View active products</span>
                </Link>
                <Link href="/dashboard/inventory?view=active&filter=low-stock" className="rounded-xl border border-yellow-300 bg-yellow-100 p-4 text-yellow-950 transition hover:bg-yellow-200 focus:outline-none focus:ring-2 focus:ring-yellow-500 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-100 dark:hover:bg-yellow-900">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-semibold">Low Stock</span>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-6 w-6"><path strokeLinecap="round" strokeLinejoin="round" d="M12 3 2.8 19a1.4 1.4 0 0 0 1.2 2h16a1.4 1.4 0 0 0 1.2-2L12 3Z"/><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 3h.01"/></svg>
                  </div>
                  <p className="mt-3 text-3xl font-bold">{lowStockItems}</p>
                  <span className="mt-2 inline-block text-sm font-medium underline underline-offset-2">View low stock</span>
                </Link>
                <Link href="/dashboard/inventory?view=active&filter=out-of-stock" className="rounded-xl border border-red-300 bg-red-100 p-4 text-red-950 transition hover:bg-red-200 focus:outline-none focus:ring-2 focus:ring-red-500 dark:border-red-800 dark:bg-red-950 dark:text-red-100 dark:hover:bg-red-900">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-semibold">Out of Stock</span>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-6 w-6"><circle cx="12" cy="12" r="9"/><path strokeLinecap="round" strokeLinejoin="round" d="M12 8v5m0 3h.01"/></svg>
                  </div>
                  <p className="mt-3 text-3xl font-bold">{outOfStockItems}</p>
                  <span className="mt-2 inline-block text-sm font-medium underline underline-offset-2">View out of stock</span>
                </Link>
              </div>
              )}
            </section>

            <section className="flex flex-col justify-center gap-4 rounded-[14px] border border-[#2e2e2e] bg-white p-5 dark:border-gray-700 dark:bg-gray-900">
              <div>
                <h2 className="text-lg font-semibold">eBay Inventory</h2>
                <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                  Active eBay Production listings
                </p>
              </div>
              <div className="flex items-center justify-between gap-4 xl:flex-col xl:items-start">
                <span className="text-3xl font-bold">{inventoryError ? "—" : activeListings}</span>
                <Link href="/dashboard/listings" className="text-sm font-semibold text-blue-600 hover:underline dark:text-blue-400">View eBay listings</Link>
              </div>
            </section>
          </div>

          <aside className="w-full space-y-5 lg:w-[340px]">
            {overview.map((item) => (
              <div
                key={item.label}
                className="rounded-[14px] border border-[#2e2e2e] bg-[#f8f8f8] p-5 dark:border-gray-700 dark:bg-gray-900"
              >
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  {item.label}
                </p>
                {item.label === "Production-active products" && inventoryItems === 0 ? (
                  <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                    Your inventory is empty. Add your first product to get started.
                  </p>
                ) : (
                  <p className="mt-2 text-3xl font-semibold">{item.value}</p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Link
                    href={item.href}
                    className="text-sm font-semibold text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {item.linkText}
                  </Link>
                  {item.label === "Production-active products" && (
                    <Link
                      href="/products/new"
                      className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700"
                    >
                      Add Product
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </aside>
        </div>
      </div>
    </main>
  );
}
