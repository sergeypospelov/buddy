# Tasks

## 1. Разрешение записи в буфер обмена

- [x] 1.1 Добавить в `desktop/main/permission-policy.ts` проверку разрешения `clipboard-sanitized-write` только для `BUDDY_ORIGIN` в главном фрейме и подключить её в `setPermissionCheckHandler` в `desktop/main/main.ts`; проверить `cd desktop && npm run test:policy`.
- [x] 1.2 Дополнить `desktop/main/permission-policy.test.ts` тестами нового разрешения: разрешено для главного фрейма `BUDDY_ORIGIN`, запрещено для других origin, подфреймов и иных разрешений; проверить `cd desktop && npm run test:policy`.

## 2. Действие копирования в ленте

- [x] 2.1 В `desktop/app/page.tsx` добавить у каждой реплики (своей и Buddy) всегда видимую нативную кнопку с `aria-label` («Скопировать реплику» / «Скопировать ответ Buddy») и обработчиком, который передаёт в `navigator.clipboard.writeText()` только `message.text` из состояния сообщения; проверить `cd desktop && npm run build` и что в буфер попадает текст без подписи автора и соседних сообщений.
- [x] 2.2 Добавить локальные стили кнопки копирования и подписи «Скопировано» в `desktop/app/globals.css` (переопределение глобального `button`, размещение в строке заголовка реплики), не меняющие `.message`, `.message p` и `.message.buddy`; проверить `cd desktop && npm run build` и визуально, что лента и отступ ответа Buddy не сдвигаются.
- [x] 2.3 Реализовать обратную связь: кратковременную подпись «Скопировано» у нажатой реплики со сбросом таймера и сообщение «Не удалось скопировать реплику.» в `notice` в футере при отказе `writeText`, не изменяя ленту; проверить `cd desktop && npm run build`.
- [x] 2.4 В обработчике кнопки копирования снимать фокус (`blur`) при клике мышью (`event.detail > 0`) и оставлять фокус при клавиатурной активации (`detail === 0`); проверить `cd desktop && npm run build` и что после клика мышью пробел запускает запись, а Tab + Enter/Space на кнопке копирует текст.

## 3. Сквозная проверка и спецификация

- [x] 3.1 Добавить в `e2e/buddy-recording.spec.ts` E2E-тест с аннотацией `[SD-009][SD-010]`: после голосового хода нажать кнопку копирования у своего транскрипта и у ответа Buddy и через `electronApp.evaluate(({ clipboard }) => clipboard.readText())` убедиться, что в буфере только текст выбранной реплики, без подписей «Вы»/«Buddy» и соседних сообщений; проверить `cd e2e && npm ci && xvfb-run -a npm test` (на macOS — `npm test`).
- [x] 3.2 Проверить соответствие ID сценариев: до синхронизации спеки выполнить `cd e2e && node spec-coverage.mjs --spec openspec/specs/spoken-dialogue/spec.md --spec openspec/changes/copy-message/specs/spoken-dialogue/spec.md` и `node --test spec-coverage.test.mjs`; убедиться, что оба ID `[SD-009][SD-010]` из названия теста распознаны и покрытие полное.

## Workflow follow-up

- Синхронизировать дельту `specs/spoken-dialogue/spec.md` в основную спеку и архивировать изменение, затем выполнить `cd e2e && npm run check:spec`, чтобы CI-проверка проходила без `--spec`.
