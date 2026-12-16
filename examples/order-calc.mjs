/**
 * Apply a percentage discount to a price.
 * @param {number} price - Original price in cents.
 * @param {number} percent - Discount percentage, 0-100.
 * @returns {number} Discounted price in cents, rounded to the nearest cent.
 */
export function applyDiscount(price, percent) {
  return Math.round(price * (1 - percent / 100))
}
