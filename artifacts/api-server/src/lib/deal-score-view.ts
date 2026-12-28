import type { DealScore } from "./deal-score";

function escape(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}
const money = (value: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 2,
}).format(value);

export function renderDealScore(result: DealScore): string {
  const disclosure = `<p class="deal-disclaimer">Estimate from persisted observed asking prices, not transaction prices, a formal appraisal or a guaranteed valuation. Inventory coverage is incomplete. Vehicle configuration, condition and availability are not independently verified. No geographic or currency adjustment; prices follow this site's USD convention.</p>`;
  const criteria = result.criteria;
  const selection = criteria ? `<p class="deal-criteria">Comparison: exact ${escape(criteria.year)} ${escape(criteria.make)} ${escape(criteria.model)} ${escape(criteria.trim)}; condition ${escape(criteria.condition)}; ${escape(Math.ceil(criteria.mileageMin).toLocaleString("en-US"))}–${escape(Math.floor(criteria.mileageMax).toLocaleString("en-US"))} miles. No year or trim broadening.</p>` : "";
  if (result.status === "insufficient_data") {
    return `<section class="summary deal-score" aria-labelledby="deal-score-title">
      <h2 id="deal-score-title">Deal Score</h2><p><strong>Not enough market data</strong></p>
      <p>${escape(result.reason)}</p>
      ${result.comparableCount === null ? "" : `<p>${result.countIsLowerBound ? "At least " : ""}${escape(result.comparableCount)} qualified comparable vehicles${result.countIsLowerBound ? " observed in the bounded query" : ""}.</p>`}
      ${selection}${disclosure}</section>`;
  }
  const direction = result.priceDifferencePercent < 0 ? "below" : result.priceDifferencePercent > 0 ? "above" : "at";
  return `<section class="summary deal-score" aria-labelledby="deal-score-title">
    <h2 id="deal-score-title">Deal Score</h2>
    <p class="deal-number"><strong>${escape(result.score)}<span> / 100</span></strong> · ${escape(result.label)}</p>
    <dl class="deal-facts">
      <div class="field"><dt>Asking price</dt><dd>${money(result.askingPrice)}</dd></div>
      <div class="field"><dt>Comparable median</dt><dd>${money(result.medianPrice)}</dd></div>
      <div class="field"><dt>Qualified comparables</dt><dd>${escape(result.comparableCount)} vehicles</dd></div>
      <div class="field"><dt>Confidence</dt><dd>${escape(result.confidence)}</dd></div>
    </dl>
    <p>${escape(Math.abs(result.priceDifferencePercent).toFixed(1))}% ${direction} the comparable median. The score measures relative asking price only; lower asking prices score higher.</p>
    ${selection}<p>Confidence uses sample size and observation age; it is never classified as high.</p>${disclosure}
  </section>`;
}
