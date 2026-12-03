const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isProductionSellerSetupAllowed(
  userId: string,
  environment: Record<string, string | undefined> = process.env,
): boolean {
  if (environment.EBAY_SELLER_SETUP_PRODUCTION_MUTATIONS_ENABLED !== "true" || !UUID_PATTERN.test(userId)) {
    return false;
  }

  const allowedUserIds = environment.EBAY_SELLER_SETUP_PRODUCTION_USER_IDS
    ?.split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean) ?? [];

  return allowedUserIds.includes(userId.toLowerCase());
}
