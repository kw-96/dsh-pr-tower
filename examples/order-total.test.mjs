import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDiscount } from './order-total.mjs'

test('applyDiscount subtracts a percentage of the original price', () => {
  assert.equal(applyDiscount(200, 10), 180)
  assert.equal(applyDiscount(500, 25), 375)
})