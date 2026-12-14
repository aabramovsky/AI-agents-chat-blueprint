// Persisted values stay compatible with 0.3.x. Labels and supported modes are provider-specific.
// `label` is the canonical text other machines and older windows show; `labelKey` names it in the catalogs.
const choices = {
  opencode: [['ask', 'permissions.opencode.ask', 'Подтверждать действия']],
  claude: [
    ['manual', 'permissions.claude.manual', 'Manual — правила Claude Code'], ['auto', 'permissions.claude.auto', 'Auto — автоматическая проверка'],
    ['edits', 'permissions.edits', 'Автопринятие правок'], ['plan', 'permissions.claude.plan', 'Plan — планирование'], ['full', 'permissions.full', 'Полный доступ'],
  ],
  codex: [
    ['ask', 'permissions.codex.ask', 'Строгий — запрашивать непроверенные команды'],
    ['manual', 'permissions.codex.manual', 'Песочница — запрос по решению модели'], ['auto', 'permissions.codex.auto', 'Песочница — автоодобрение'], ['full', 'permissions.full', 'Полный доступ'],
  ],
  fake: [['full', 'permissions.full', 'Полный доступ'], ['edits', 'permissions.edits', 'Автопринятие правок'], ['ask', 'permissions.fake.ask', 'Спрашивать разрешение']],
};

export function canonicalPermission(provider, mode) {
  if (provider === 'claude' && mode === 'ask') return 'manual';
  if (provider === 'codex' && mode === 'edits') return 'manual';
  return mode;
}

export function permissionOptions(provider, unavailable = {}) {
  return (choices[provider] ?? choices.fake).map(([value, labelKey, label, legacy = false]) => ({
    value, label, labelKey, legacy, disabled: Boolean(unavailable[value]), reason: unavailable[value] ?? null,
  }));
}

export function validPermission(provider, mode) {
  return permissionOptions(provider).some(option => option.value === canonicalPermission(provider, mode));
}
