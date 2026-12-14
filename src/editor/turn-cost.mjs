// Comparable estimates only. A change in shared allowance cannot be attributed to this turn.
// Standard credits per million tokens, https://learn.chatgpt.com/docs/pricing (2026-12-13).
const rates = new Map([
  ['gpt-6.3-astra', [200, 10, 1000]], ['gpt-6.2-astra', [200, 10, 1000]],
  ['gpt-6-astra', [250, 25, 1250]], ['gpt-6.2-sol', [50, 2.5, 250]],
  ['gpt-6.1-sol', [50, 2.5, 250]], ['gpt-6-sol', [50, 5, 250]],
  ['gpt-6.1-terra', [25, 1.25, 125]], ['gpt-6-luna', [2.5, 0.25, 12.5]],
]);
const price = value => Number.isFinite(value) && value >= 0;

export function codexCost(model, usage) {
  const rate = rates.get(model);
  if (!rate || !usage) return {};
  const { input, cached, output } = usage;
  const amount = ((input - cached) * rate[0] + cached * rate[1] + output * rate[2]) / 1e6;
  return { cost: { amount, unit: 'credits', source: 'standard-20261213' } };
}

// The first cumulative result of a resumed session can include previous turns.
// Use the per-result map only, even on a fresh session.
export function claudeCost(event, lastModel) {
  const byModel = event.model_usage_since_last_result;
  const ids = byModel && typeof byModel === 'object' ? Object.keys(byModel) : [];
  const model = ids.length ? ids.join(', ') : lastModel;
  const values = ids.map(id => byModel[id]?.costUSD);
  if (!values.length || !values.every(price)) return model ? { model } : {};
  const amount = values.reduce((a, b) => a + b, 0);
  return { model, cost: { amount, unit: 'USD', source: 'claude-result' } };
}

export function openCodeCost({ costUsd, costSource }) {
  if (price(costUsd) && (costUsd > 0 ? costSource === 'reported' : costSource === 'verified-zero'))
    return { cost: { amount: costUsd, unit: 'USD', source: 'opencode-' + costSource } };
  return {};
}

export function validCost(cost) {
  if (!price(cost?.amount)) return false;
  return cost.unit === 'credits' ? cost.source === 'standard-20261213'
    : cost.unit === 'USD' && (cost.source === 'claude-result' ||
      (cost.amount === 0 ? cost.source === 'opencode-verified-zero' : cost.source === 'opencode-reported'));
}
