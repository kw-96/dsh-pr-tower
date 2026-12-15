/**
 * Apply a percentage discount to a price.
 * @param {number} price - Original price in cents.
 * @param {number} percent - Discount percentage, 0-100.
 * @returns {number} Discounted price in cents.
 */
export function applyDiscount(price, percent) {
  return price - (price * percent) / 100
}