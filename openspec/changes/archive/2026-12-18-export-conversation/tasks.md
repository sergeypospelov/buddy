# Tasks

## 1. Действие экспорта в ленте

- [x] 1.1 В `desktop/app/page.tsx` добавить функцию формирования Markdown из массива `messages` (заголовок `# Разговор с Buddy`, блоки `## Вы` / `## Buddy` с исходным `message.text` без экранирования в порядке сообщений, завершающий перевод строки) и скачивание через `Blob` с `text/markdown;charset=utf-8`, временную ссылку `<a download="buddy-conversation.md">` в `document.body`, `click()`, удаление ссылки и отложенный `URL.revokeObjectURL` через `setTimeout(..., 1000)`; проверить `cd desktop && npm run build`.
- [x] 1.2 Добавить в `<header>` кнопку «Скачать .md» (`aria-label="Скачать разговор в файл .md"`, скрытую при `messages.length === 0`) и общий flex-контейнер с `gap` для неё и кнопки «Новый разговор»; добавить локальный стиль кнопки экспорта в `desktop/app/globals.css`, не меняющий `.message` и `.message.buddy`; проверить `cd desktop && npm run build` и визуально, что шапка не ломается при видимой кнопке «Новый разговор» и в узком окне.
- [x] 1.3 Реализовать правило фокуса (blur при `event.detail > 0`, сохранение фокуса при `detail === 0`) и обработку синхронной ошибки формирования Blob/клика через `setNotice('Не удалось скачать разговор.')` без изменения ленты и без дополнительного `notice` при успехе; проверить `cd desktop && npm run build`.

## 2. Сквозная проверка

- [x] 2.1 Добавить в `e2e/buddy-recording.spec.ts` E2E-тест с аннотацией `[SD-011][SD-012]`: хук `session.defaultSession.once('will-download', ...)` через `electronApp.evaluate` до клика с `item.setSavePath()` в scratch-каталог, проверкой `item.getFilename() === 'buddy-conversation.md'` и ожиданием `item.once('done', ...)` со `state === 'completed'`; ход 1 через реальный Go-fake, ход 2 через `page.route('**/v1/turns', ...)` с другими текстами, экспорт и проверка в файле ровно 4 реплик в порядке Вы, Buddy, Вы, Buddy; затем `page.reload()`, проверка пустой ленты и `localStorage.length === 0 && sessionStorage.length === 0`, новый ход через `page.route` с новыми текстами, повторный экспорт и проверка отсутствия старых текстов; проверить `cd e2e && npm test` (на Ubuntu CI — `xvfb-run -a npm test`).
- [x] 2.2 Проверить полярный случай фокуса в E2E (после клика мышью по кнопке экспорта пробел запускает запись, при клавиатурной активации фокус остаётся на кнопке) и что кнопка экспорта отсутствует в пустом разговоре; проверить `cd e2e && npm test`.
- [x] 2.3 Проверить соответствие ID сценариев до синхронизации: `cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md --spec ../openspec/changes/export-conversation/specs/spoken-dialogue/spec.md` и `node --test spec-coverage.test.mjs`; убедиться, что `[SD-011][SD-012]` распознаны и покрытие полное, а также что `openspec validate --all --strict` проходит.

## 3. Регрессия и итог

- [x] 3.1 Прогнать `cd desktop && npm run test:policy`, `cd desktop && npm run build` и полный `cd e2e && npm test`; убедиться, что `SD-001`–`SD-010` не затронуты, Go-сервер и `desktop/main/permission-policy.ts` не изменены; перед коммитом откатить патч `desktop/package-lock.json` от `next build` (`git checkout -- desktop/package-lock.json`).

## Workflow follow-up

- Синхронизировать дельту в основную спеку, архивировать изменение и выполнить `cd e2e && npm run check:spec` без второго `--spec`.
