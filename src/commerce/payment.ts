import { ApiError } from "../lib/errors.js";
import { DECLINE_TEST_NUMBER, digitsOnly } from "./pricing.js";

/**
 * Mock payment gateway: every valid card succeeds except the decline test number.
 * ponytail: the only place that knows about payment. With a real gateway (Stripe...) the card data goes to the gateway
 * from the browser, this takes a payment token instead, and the Idempotency-Key is passed through as the gateway's own key.
 */
export function authorizeCard(card: { number: string }) {
  if (digitsOnly(card.number) === DECLINE_TEST_NUMBER) throw new ApiError("cardDeclined", "Your card was declined");
}
