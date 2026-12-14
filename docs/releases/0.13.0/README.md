# Agents Chat 0.13.0

## Русский

Перед обновлением завершите ходы и остановите работающие экземпляры программы.
Сохраните резервную копию Editor. Журнал записывает каждое событие со сбросом на
диск и делится на части по мере роста. После первого разбиения прежние версии
не смогут открыть этот корень Editor. Установщик блокирует такой откат.

- В статистике агента дважды щёлкните ход, чтобы увидеть реплики и ответ.
  Можно выбрать несколько ходов, посмотреть суммарный расход и сохранить
  диалог с данными JSON или YAML. Вложения добавляются по выбору.
- Объединяйте ходы участников в задачи вручную, отмечайте начало задачи при
  отправке и передавайте её коллегам. Можно подготовить файл для анализа
  истории, проверить предложенную группировку и применить выбранные изменения.
  Сравнение моделей и команд учитывает кэш, время, полноту данных и тарифы.
- При удалении участника, чата или проекта сохраняется история. Её можно
  открыть для чтения или скопировать отдельно. Удаление не стирает эти данные.
- Добавлена поддержка отдельного OpenCode 2.5.1 на Windows x64. Установите
  его дополнительно и подключите провайдеров в его профиле.
  Доступность данных о лимитах зависит от провайдера.
- В Telegram можно отдельно включить пересылку служебных событий и сообщений
  между агентами. Обе опции по умолчанию выключены. Доступна дополнительная
  локальная озвучка ответов на русском.

После предыдущей публичной версии 0.9.2 также добавлены интерфейс на русском
и английском, Markdown с таблицами, сворачивание проектов, показатели кэша и
контекста, защита блокировок и восстановление после прерванного обновления.

## English

Let active turns finish and stop running instances before upgrading. Back up
Editor first. The journal flushes each saved event to disk and splits as it
grows. After the first split, earlier versions cannot open that Editor root.
The installer blocks rollback in this state.

- Double-click a turn in an agent’s usage table to see the dialogue. Select
  several turns for totals and export, including JSON or YAML and optional files.
- Group work across agents, mark tasks at send time and pass them to teammates.
  Review proposed groupings from a file before applying them. Compare models and
  teams using measured usage, cache, time, coverage and configurable rates.
- Removing a member, chat or project retains its history for read-only access
  and optional copying. Removal does not erase the underlying data.
- Optional OpenCode 2.5.1 on Windows x64 uses its own profile. Configure provider
  access there. Available limit data varies by provider.
- Telegram has separate switches for service events and agent exchanges, both
  off by default. Optional local Russian voice replies are available.

Changes since public release 0.9.2 also include English and Russian interface
options, Markdown tables, collapsible projects, cache and context statistics,
improved lock handling and recovery after interrupted upgrades.
