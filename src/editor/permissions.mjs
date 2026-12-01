// Persisted values stay compatible with 0.3.x. Labels and supported modes are provider-specific.
const choices = {
  claude: [
    ['manual', 'Manual — правила Claude Code'], ['auto', 'Auto — автоматическая проверка'],
    ['edits', 'Автопринятие правок'], ['plan', 'Plan — планирование'], ['full', 'Полный доступ'],
  ],
  codex: [
    ['ask', 'Строгий — запрашивать непроверенные команды'],
    ['manual', 'Песочница — запрос по решению модели'], ['auto', 'Песочница — автоодобрение'], ['full', 'Полный доступ'],
  ],
  fake: [['full', 'Полный доступ'], ['edits', 'Автопринятие правок'], ['ask', 'Спрашивать разрешение']],
};

export function canonicalPermission(provider, mode) {
  if (provider === 'claude' && mode === 'ask') return 'manual';
  if (provider === 'codex' && mode === 'edits') return 'manual';
  return mode;
}

export function permissionOptions(provider, unavailable = {}) {
  return (choices[provider] ?? choices.fake).map(([value, label, legacy = false]) => ({
    value, label, legacy, disabled: Boolean(unavailable[value]), reason: unavailable[value] ?? null,
  }));
}

export function validPermission(provider, mode) {
  return permissionOptions(provider).some(option => option.value === canonicalPermission(provider, mode));
}
