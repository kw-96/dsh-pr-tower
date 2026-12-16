import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDiscount } from './order-calc.mjs'

test('applyDiscount subtracts a percentage of the original price', () => {
  assert.equal(applyDiscount(200, 10), 180)
  assert.equal(applyDiscount(500, 25), 375)
})

test('applyDiscount returns whole cents for fractional results', () => {
  assert.equal(applyDiscount(199, 15), 169)
  assert.equal(applyDiscount(100, 0), 100)
  assert.equal(applyDiscount(100, 100), 0)
})
