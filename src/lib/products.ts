export const productSports = ["NHL", "NBA", "NFL", "MLB"] as const;

export type ProductSport = (typeof productSports)[number];

export function isProductSport(sport: unknown): sport is ProductSport {
  return typeof sport === "string" && productSports.some((supportedSport) => supportedSport === sport);
}

export function getProductSport(sport: unknown): ProductSport | null {
  if (sport === undefined || sport === null) return "NHL";
  return isProductSport(sport) ? sport : null;
}

export function filterProductsBySport<T extends { sport?: unknown }>(
  products: T[],
  sport: ProductSport,
): T[] {
  return products.filter((product) => getProductSport(product.sport) === sport);
}

export function getProductSeasons<T extends { season?: unknown }>(products: readonly T[]): string[] {
  const seasons = new Set(
    products.flatMap((product) =>
      typeof product.season === "string" && product.season.trim()
        ? [product.season.trim()]
        : [],
    ),
  );

  return [...seasons].sort((left, right) => {
    const leftYear = Number(left.match(/(?:19|20)\d{2}/)?.[0]);
    const rightYear = Number(right.match(/(?:19|20)\d{2}/)?.[0]);
    const hasLeftYear = Number.isFinite(leftYear) && leftYear > 0;
    const hasRightYear = Number.isFinite(rightYear) && rightYear > 0;

    if (hasLeftYear && hasRightYear && leftYear !== rightYear) return rightYear - leftYear;
    if (hasLeftYear !== hasRightYear) return hasLeftYear ? -1 : 1;
    return right.localeCompare(left, "cs-CZ", { numeric: true, sensitivity: "base" });
  });
}
