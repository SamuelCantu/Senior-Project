"use client";

import Link from "next/link";
import { Suspense } from "react";
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import AuthNav from "@/components/AuthNav";

type InventoryProduct = {
  id: string;
  title: string;
  sku: string;
  price: number | string;
  quantity: number;
  status: string;
  category: string | null;
  listingState: "active-production" | "sandbox-only" | "not-active";
  productionListingIds: string[];
};

type InventoryClassificationResponse = {
  error?: string;
  classifications: Record<string, InventoryProduct["listingState"]>;
  productionListingIds?: Record<string, string[]>;
};

type InventoryView = "active" | "unlisted" | "sandbox" | "all";
type QuantityFilter = "all" | "low-stock" | "out-of-stock";

export default function InventoryPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center">Loading inventory...</div>}>
      <InventoryContent />
    </Suspense>
  );
}

function InventoryContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedView = searchParams.get("view");
  const inventoryView: InventoryView = requestedView === "unlisted" || requestedView === "sandbox" || requestedView === "all"
    ? requestedView
    : "active";
  const requestedFilter = searchParams.get("filter");
  const quantityFilter: QuantityFilter = requestedFilter === "low-stock" || requestedFilter === "out-of-stock"
    ? requestedFilter
    : "all";

  const [products, setProducts] =
    useState<InventoryProduct[]>([]);

  const [quantityInputs, setQuantityInputs] =
    useState<Record<string, string>>({});

  const [savingProductId, setSavingProductId] =
    useState<string | null>(null);

  const [loading, setLoading] =
    useState(true);

  const [error, setError] =
    useState("");

  const [message, setMessage] =
    useState("");

  const filteredProducts = products.filter((product) => {
    if (quantityFilter === "low-stock" && (product.quantity < 1 || product.quantity > 3)) return false;
    if (quantityFilter === "out-of-stock" && product.quantity !== 0) return false;
    if (quantityFilter !== "all") return inventoryView === "active" ? product.listingState === "active-production" : inventoryView === "unlisted" ? product.listingState === "not-active" : inventoryView === "sandbox" ? product.listingState === "sandbox-only" : true;
    if (inventoryView === "active") return product.listingState === "active-production";
    if (inventoryView === "unlisted") return product.listingState === "not-active";
    if (inventoryView === "sandbox") return product.listingState === "sandbox-only";
    if (inventoryView === "all") return true;
    return true;
  });

  useEffect(() => {
    const supabase = createClient();

    async function loadInventory() {
      setLoading(true);
      setError("");

      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError || !user) {
        router.push("/login");
        return;
      }

      const {
        data,
        error: productsError,
      } = await supabase
        .from("products")
        .select(`
          id,
          title,
          sku,
          price,
          quantity,
          status,
          category
        `)
        .eq("user_id", user.id)
        .order("created_at", {
          ascending: false,
        });

      if (productsError) {
        console.error(
          "Inventory error:",
          productsError.message,
          productsError.code,
          productsError.details
        );

        setError(
          "Could not load your inventory."
        );

        setLoading(false);
        return;
      }

      const productRows = data ?? [];
      let classificationData: InventoryClassificationResponse;
      try {
        const classificationResponse = await fetch("/api/inventory/classification", { cache: "no-store" });
        classificationData = await classificationResponse.json() as InventoryClassificationResponse;
        if (!classificationResponse.ok) {
          throw new Error(classificationData.error ?? "Could not determine which products have active Production listings.");
        }
      } catch (classificationError) {
        console.error("Could not determine inventory listing classifications:", classificationError);
        setError(classificationError instanceof Error ? classificationError.message : "Could not determine which products have active Production listings. Please try again.");
        setLoading(false);
        return;
      }

      const loadedProducts = productRows.map((product) => ({
        ...product,
        listingState: classificationData.classifications[product.id] ?? "not-active",
        productionListingIds: classificationData.productionListingIds?.[product.id] ?? [],
      })) as InventoryProduct[];

      setProducts(loadedProducts);

      const initialQuantityInputs:
        Record<string, string> = {};

      for (const product of loadedProducts) {
        initialQuantityInputs[
          product.id
        ] = product.quantity.toString();
      }

      setQuantityInputs(
        initialQuantityInputs
      );

      setLoading(false);
    }

    loadInventory();
  }, [router]);

  async function handleSaveQuantity(
    product: InventoryProduct
  ) {
    const quantityValue =
      quantityInputs[product.id];

    const newQuantity =
      Number(quantityValue);

    if (
      !Number.isInteger(newQuantity) ||
      newQuantity < 0
    ) {
      setError(
        "Quantity must be a whole number that is 0 or greater."
      );

      return;
    }

    setSavingProductId(product.id);

    setError("");
    setMessage("");

    const supabase = createClient();

    let newStatus =
      product.status;

    if (
      newQuantity === 0 &&
      product.status === "AVAILABLE"
    ) {
      newStatus = "SOLD_OUT";
    }

    if (
      newQuantity > 0 &&
      product.status === "SOLD_OUT"
    ) {
      newStatus = "AVAILABLE";
    }

    const {
      data: updatedProduct,
      error: updateError,
    } = await supabase
      .from("products")
      .update({
        quantity: newQuantity,
        status: newStatus,
        updated_at:
          new Date().toISOString(),
      })
      .eq("id", product.id)
      .select(`
        id,
        quantity,
        status
      `)
      .single();

    if (
      updateError ||
      !updatedProduct
    ) {
      console.error(
        "Quantity update error:",
        updateError
      );

      setError(
        "Could not update the product quantity."
      );

      setSavingProductId(null);
      return;
    }

    setProducts(
      (currentProducts) =>
        currentProducts.map(
          (currentProduct) =>
            currentProduct.id ===
            product.id
              ? {
                  ...currentProduct,

                  quantity:
                    updatedProduct.quantity,

                  status:
                    updatedProduct.status,
                }
              : currentProduct
        )
    );

    setQuantityInputs(
      (currentInputs) => ({
        ...currentInputs,

        [product.id]:
          updatedProduct.quantity.toString(),
      })
    );

    setMessage(
      `${product.title} quantity updated to ${updatedProduct.quantity}.`
    );

    setSavingProductId(null);
  }

  if (loading) {
    return (
      <main className="min-h-screen bg-gray-50 dark:bg-gray-950 flex items-center justify-center">
        <p className="text-gray-600 dark:text-gray-400">
          Loading inventory...
        </p>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      {/* HEADER */}

      <header className="border-b bg-white dark:border-gray-700 dark:bg-gray-900">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <Link
            href="/"
            className="text-xl font-bold text-blue-600"
          >
            ListNexus
          </Link>

          <nav className="flex items-center gap-5 text-sm font-medium">
            <Link
              href="/dashboard"
              className="hover:text-blue-600"
            >
              Dashboard
            </Link>

            <AuthNav showDashboard={false} />
          </nav>
        </div>
      </header>

      {/* CONTENT */}

      <section className="mx-auto max-w-6xl px-6 py-10">
        <div className="mb-8">
          <p className="mb-2 font-semibold text-blue-600">
            Central Inventory
          </p>

          <h1 className="text-3xl font-bold">
            Inventory Items
          </h1>

          <p className="mt-2 text-gray-600 dark:text-gray-400">
            View your ListNexus products and update
            available quantity.
          </p>
          <nav aria-label="Inventory filters" className="mt-5 flex flex-wrap gap-2">
            {[
              { key: "active", label: "Active Production" },
              { key: "unlisted", label: "Not actively listed" },
              { key: "sandbox", label: "Sandbox only" },
              { key: "all", label: "All products" },
            ].map((filter) => (
              <Link
                key={filter.key}
                href={`/dashboard/inventory?view=${filter.key}`}
                onClick={() => {
                }}
                aria-current={inventoryView === filter.key ? "page" : undefined}
                className={`rounded-full px-4 py-2 text-sm font-semibold ${inventoryView === filter.key ? "bg-blue-600 text-white" : "border bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"}`}
              >
                {filter.label}
              </Link>
            ))}
          </nav>
          {(inventoryView !== "all" || quantityFilter !== "all") && (
            <p className="mt-3 text-sm text-gray-600 dark:text-gray-400">
              {quantityFilter !== "all" ? `Showing ${quantityFilter === "low-stock" ? "products with quantities from 1 to 3" : "products with zero quantity"}.` : inventoryView === "active" ? "Showing products with an ACTIVE Production marketplace listing. Sandbox records are excluded." : inventoryView === "unlisted" ? "Showing products without an ACTIVE Production listing. These remain available to manage and publish." : "Showing products with Sandbox listing mappings and no ACTIVE Production listing."}
            </p>
          )}
        </div>

        {/* ERROR */}

        {error && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        )}

        {/* SUCCESS */}

        {message && (
          <div className="mb-6 rounded-lg border border-green-200 bg-green-50 p-4 text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
            {message}
          </div>
        )}

        {/* EMPTY */}

        {!error &&
          filteredProducts.length === 0 && (
            <div className="rounded-xl border bg-white p-8 text-center shadow-sm dark:border-gray-700 dark:bg-gray-900">
              <h2 className="text-xl font-semibold">
                {inventoryView === "active" ? "No active Production listings" : "No products in this view"}
              </h2>

              <p className="mt-2 text-gray-600 dark:text-gray-400">
                {inventoryView === "active" ? "Products appear here after they have an ACTIVE Production marketplace listing. Choose All products to manage unpublished products." : "There are no products matching this view."}
              </p>

              <Link
                href="/products/new"
                className="mt-5 inline-block font-semibold text-blue-600 hover:underline"
              >
                Add product →
              </Link>
            </div>
          )}

        {/* TABLE */}

        {!error &&
          filteredProducts.length > 0 && (
            <div className="overflow-x-auto rounded-xl border bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900">
              <table className="w-full text-left">
                <thead className="border-b bg-gray-50 text-sm dark:border-gray-700 dark:bg-gray-800">
                  <tr>
                    <th className="px-5 py-4">
                      Item
                    </th>

                    <th className="px-5 py-4">
                      SKU
                    </th>

                    <th className="px-5 py-4">
                      Category
                    </th>

                    <th className="px-5 py-4">
                      Price
                    </th>

                    <th className="px-5 py-4">
                      Status
                    </th>

                    <th className="px-5 py-4">
                      Listing
                    </th>

                    <th className="px-5 py-4">
                      Website
                    </th>

                    <th className="px-5 py-4">
                      Quantity
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {filteredProducts.map(
                    (product) => (
                      <tr
                        key={product.id}
                        className="border-b last:border-b-0 dark:border-gray-700"
                      >
                        {/* ITEM */}

                        <td className="px-5 py-4 font-medium">
                          {product.title}
                        </td>

                        {/* SKU */}

                        <td className="px-5 py-4 text-sm text-gray-600 dark:text-gray-400">
                          {product.sku}
                        </td>

                        {/* CATEGORY */}

                        <td className="px-5 py-4">
                          {product.category ||
                            "—"}
                        </td>

                        {/* PRICE */}

                        <td className="px-5 py-4">
                          $
                          {Number(
                            product.price
                          ).toFixed(2)}
                        </td>

                        {/* STATUS */}

                        <td className="px-5 py-4">
                          {product.status ===
                          "AVAILABLE" ? (
                            <span className="rounded-full bg-green-100 px-3 py-1 text-sm font-semibold text-green-700 dark:bg-green-950 dark:text-green-300">
                              Available
                            </span>
                          ) : (
                            <span className="rounded-full bg-gray-200 px-3 py-1 text-sm font-semibold text-gray-700 dark:bg-gray-700 dark:text-gray-300">
                              {product.status ===
                              "SOLD_OUT"
                                ? "Sold Out"
                                : product.status}
                            </span>
                          )}
                        </td>

                        <td className="px-5 py-4 text-sm">
                          {product.listingState === "active-production" ? "Active Production" : product.listingState === "sandbox-only" ? "Sandbox only" : "Not actively listed"}
                        </td>

                        <td className="px-5 py-4 text-sm">
                          {product.listingState === "active-production" && product.productionListingIds.length > 0 ? (
                            <div className="flex flex-col items-start gap-1">
                              {product.productionListingIds.map((listingId) => (
                                <a
                                  key={listingId}
                                  href={`https://www.ebay.com/itm/${encodeURIComponent(listingId)}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
                                >
                                  View on eBay
                                  <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5" xmlns="http://www.w3.org/2000/svg">
                                    <path d="M11 3h6v6M17 3 9 11M15 11v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                </a>
                              ))}
                            </div>
                          ) : (
                            <span className="text-gray-500 dark:text-gray-400">Not listed</span>
                          )}
                        </td>

                        {/* QUANTITY */}

                        <td className="px-5 py-4">
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={
                                quantityInputs[
                                  product.id
                                ] ?? ""
                              }
                              onChange={(
                                event
                              ) =>
                                setQuantityInputs(
                                  (
                                    currentInputs
                                  ) => ({
                                    ...currentInputs,

                                    [product.id]:
                                      event
                                        .target
                                        .value,
                                  })
                                )
                              }
                              className="w-20 rounded-lg border px-3 py-2 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                            />

                            <button
                              type="button"
                              onClick={() =>
                                handleSaveQuantity(
                                  product
                                )
                              }
                              disabled={
                                savingProductId ===
                                product.id
                              }
                              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:bg-gray-400"
                            >
                              {savingProductId ===
                              product.id
                                ? "Saving..."
                                : "Save"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  )}
                </tbody>
              </table>
            </div>
          )}
      </section>
    </main>
  );
}