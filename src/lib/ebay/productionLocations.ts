export type ProductionEbayLocation = {
  merchantLocationKey: string;
  name: string;
};

export class ProductionEbayLocationError extends Error {
  constructor(message: string, readonly status: number, readonly errorCodes: number[] = [], readonly details: Array<{ errorId?: number; domain?: string; message?: string; longMessage?: string }> = []) {
    super(message);
    this.name = "ProductionEbayLocationError";
  }

}

function sanitizedErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(access_token|refresh_token|client_secret|password)=([^&\s]+)/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 1000);
}

async function locationError(response: Response): Promise<ProductionEbayLocationError> {
  let message = "Could not retrieve eBay inventory locations.";
  const errorCodes: number[] = [];
  const details: Array<{ errorId?: number; domain?: string; message?: string; longMessage?: string }> = [];
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "errors" in body && Array.isArray(body.errors)) {
      for (const item of body.errors) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const detail = {
          ...(typeof record.errorId === "number" ? { errorId: record.errorId } : {}),
          ...(sanitizedErrorText(record.domain) ? { domain: sanitizedErrorText(record.domain) } : {}),
          ...(sanitizedErrorText(record.message) ? { message: sanitizedErrorText(record.message) } : {}),
          ...(sanitizedErrorText(record.longMessage) ? { longMessage: sanitizedErrorText(record.longMessage) } : {}),
        };
        details.push(detail);
        if (detail.errorId !== undefined) errorCodes.push(detail.errorId);
        if (message === "Could not retrieve eBay inventory locations." && detail.message) {
          message = detail.message;
        }
      }
    }
  } catch {
    // Keep the operation-specific message when eBay returns a non-JSON body.
  }
  return new ProductionEbayLocationError(message, response.status, errorCodes, details);
}

export async function getProductionEbayLocations(
  accessToken: string,
  apiBase = "https://api.ebay.com"
): Promise<ProductionEbayLocation[]> {
  const locations: ProductionEbayLocation[] = [];
  let offset = 0;
  let total = 0;

  do {
    const response = await fetch(
      `${apiBase}/sell/inventory/v1/location?limit=100&offset=${offset}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
        cache: "no-store",
      }
    );

    if (!response.ok) {
      console.error("eBay inventory location list failed:", {
        status: response.status,
      });
      throw await locationError(response);
    }

    const data: {
      locations?: Array<{
        merchantLocationKey?: string;
        merchantLocationStatus?: string;
        name?: string;
      }>;
      total?: number;
    } = await response.json();

    total = data.total ?? 0;
    if (!Array.isArray(data.locations)) {
      throw new ProductionEbayLocationError("eBay returned an unexpected inventory location response.", response.status);
    }
    for (const location of data.locations ?? []) {
      if (!location || typeof location !== "object" || typeof location.merchantLocationStatus !== "string" || (location.merchantLocationStatus === "ENABLED" && (typeof location.merchantLocationKey !== "string" || !location.merchantLocationKey)) || (location.name !== undefined && typeof location.name !== "string")) {
        throw new ProductionEbayLocationError("eBay returned an invalid inventory location entry.", response.status);
      }
      if (
        location.merchantLocationStatus === "ENABLED" &&
        location.merchantLocationKey
      ) {
        locations.push({
          merchantLocationKey: location.merchantLocationKey,
          name: location.name ?? location.merchantLocationKey,
        });
      }
    }

    offset += (data.locations ?? []).length;
    if (!data.locations?.length) {
      break;
    }
  } while (offset < total);

  return locations;
}
