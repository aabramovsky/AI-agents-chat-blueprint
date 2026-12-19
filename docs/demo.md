# One checkout fix in 30 seconds

[Watch the captioned MP4](https://raw.githubusercontent.com/aabramovsky/AI-agents-chat-blueprint/main/docs/images/checkout.mp4) · [Try it yourself](start.md#run-a-first-project) · [По-русски](#по-русски)

Five stills from the Editor with a simulated project, messages and usage data.
This silent walkthrough illustrates the workflow. It includes no live payment,
provider calls, voice samples or timing measurements.

| Time | What happens in the demo |
| --- | --- |
| 00:00 | A customer clicked Pay twice. The owner asks Codex to reproduce the duplicate charge, fix it and request a review. |
| 00:06 | In [Team messages](images/team-en.png), Claude Code finds two requests and adds a single key per checkout. OpenCode checks what happens when the server saves the order but the response gets lost. |
| 00:12 | [Codex reports](images/workspace-en.png) that both the double click and the retry produced one order and one charge. |
| 00:18 | [Token usage](images/usage-en.png) breaks down the developer’s six turns, including cached input. The values are illustrative. |
| 00:24 | [Telegram settings](images/telegram-en.png) show how to add a spoken answer in Russian after the final text. |

## По-русски

[Видео с английскими подписями](https://raw.githubusercontent.com/aabramovsky/AI-agents-chat-blueprint/main/docs/images/checkout.mp4) · [Создать команду](quickstart.ru.md#4-проект-и-команда)

Пять кадров интерфейса с вымышленным проектом, перепиской и расходом токенов.
Ролик без звука. Платежи и модели не запускались. Время показа условное.

- **00:00** Покупатель дважды нажал «Оплатить». Владелец просит Codex воспроизвести ошибку, исправить её и получить независимую проверку.
- **00:06** В [переписке](images/team-ru.png) Claude Code обнаруживает два запроса и вводит единый ключ оплаты. OpenCode проверяет повторную отправку после потери ответа сервера.
- **00:12** [Координатор сообщает](images/workspace-ru.png), что оба сценария дали по одному заказу и списанию.
- **00:18** [Статистика](images/usage-ru.png) показывает шесть ходов разработчика и использование кеша.
- **00:24** В [настройках Telegram](images/telegram-ru.png) можно включить голосовое сообщение по-русски после итогового текста.
