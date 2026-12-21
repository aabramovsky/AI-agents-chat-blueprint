# Agents Chat 0.17.0

## Dictate into an Editor draft on Windows

Click the microphone beside Send. Speak and type in the same message.
The level meter shows when the microphone is listening. Words appear
as you speak. You can edit them immediately. Click the microphone again,
wait for the last words, then review and send the draft yourself.

Dictation uses the optional local speech component on Windows x64.
Choose `-Voice yes` during installation and allow desktop apps to use
your microphone in Windows. If local Telegram voice recognition already
works, the same component is ready. You can use Editor dictation without
connecting Telegram. The recording stays on your computer.

The first use loads the model. Open chat settings to unload it now or
choose when to release memory after inactivity. The default is two hours.
Other options are 15 minutes, one hour and keeping the model loaded until
manual unload or Manager shutdown. All Editor windows share the model.

## Диктовка в черновик Editor для Windows

Нажмите микрофон рядом со стрелкой отправки. Индикатор покажет уровень
звука. Текст появляется по мере распознавания. Можно печатать и говорить
в одном сообщении, сразу исправляя слова. Нажмите микрофон ещё раз,
дождитесь последних слов, проверьте черновик и отправьте его сами.

Для Windows x64 при установке выберите `-Voice yes` и разрешите классическим
приложениям доступ к микрофону. Если уже работает локальное распознавание
голосовых сообщений Telegram, компонент установлен. Для диктовки в Editor
подключать Telegram не требуется. Запись обрабатывается на вашем компьютере.

Модель загружается при первом использовании. Откройте настройки чата,
чтобы выгрузить её сразу или изменить срок удержания в памяти. По умолчанию
это два часа простоя. Можно выбрать 15 минут, один час или оставить модель
в памяти до ручной выгрузки либо завершения Manager. Модель общая для всех окон.

## Upgrade / Обновление

Save drafts, close Editor windows and stop Manager. Follow `INSTALL.md`
using the same installation and data folders. Resume guest listeners
after the upgrade. Browser Control stays at 0.5.0.

Сохраните черновики, закройте окна Editor и остановите Manager. Следуйте
инструкции в `INSTALL.md` и используйте прежние папки установки и данных.
После обновления возобновите работу гостевых слушателей. Версия Browser
Control остаётся 0.5.0.
