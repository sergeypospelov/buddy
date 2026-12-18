# Tasks

## 1. Сервер: контракт сложности и промпты

- [x] 1.1 В `server/turns.go` добавить тип/константы уровня (`simple` по умолчанию, `complex`), разбор опционального multipart-поля `complexity` (отсутствие → `simple`, дубль → 400 `invalid_request`, пустое/недопустимое → 400 `invalid_complexity` до вызова AI), параметр `level string` в `TurnAI.Reply` и передачу уровня из обработчика; проверить `cd server && go vet ./... && go test ./...`.
- [x] 1.2 В `server/groq.go` заменить зашитый системный промпт выбором по уровню: `simple` — короткие 1–2 фразы и повседневная лексика, `complex` — более разнообразная лексика и сложные конструкции по той же теме; оба на английском и без исправления ошибок; историю, модель и формат запроса не менять; проверить `cd server && go test ./...`.
- [x] 1.3 В `server/e2e_ai_fake.go` сохранить ветку `retryTest` и прежнюю логику для `simple`, для `complex` (вне retryTest) возвращать детерминированный развёрнутый ответ; проверить `cd server && go test -tags e2e ./...`.

## 2. Go-тесты

- [x] 2.1 Обновить `server/turns_test.go`: `fakeAI` запоминает `level`; добавить проверки «без поля → simple», «simple/complex доходят до fakeAI», «пустое/недопустимое значение → 400 invalid_complexity без вызова AI», «дубль поля → 400 invalid_request»; проверить `cd server && go test ./...`.
- [x] 2.2 Обновить `server/groq_test.go`: подтесты `Reply` для `simple` и `complex` — system-промпты различаются и содержат требования режима, история/transcript/роли идентичны; добавить `server/e2e_ai_fake_test.go` с `//go:build e2e` (разные ответы simple vs complex при одинаковых history/transcript для длин 0 и 2, прежние ответы simple); обновить вызов `Reply` в `server/groq_smoke_test.go` (build-тег `groq_smoke`) на `simple` и проверить компиляцию `cd server && go test -tags groq_smoke -run '^$' ./...`; проверить `cd server && go vet ./... && go test ./... && go test -tags e2e ./...`.

## 3. Клиент: переключатель сложности

- [x] 3.1 В `desktop/app/page.tsx` добавить состояние `complexity: 'simple' | 'complex'` (по умолчанию `simple`), поле `complexity` в `FailedTurn`, передавать `form.append('complexity', level)` в `sendTurn` (текущий режим для хода, сохранённый в `failedTurn` для «Повторить»), сбрасывать `complexity` в `simple` в `startNewConversation()`; переключение не очищает `messages`, `failedTurn`, `topicIndex`, `copiedIndex` и не отправляет запросов; проверить `cd desktop && npm run build`.
- [x] 3.2 Отрисовать в `<header>` внутри `.header-actions` всегда видимый segmented control `.levels` (`role="group" aria-label="Сложность речи"`), кнопки `type="button"` с `aria-pressed` «Простой» / «Сложный» и `disabled={status !== 'ready'}`; добавить обработчик с blur при `event.detail > 0` (включая клик по уже активной кнопке) и сохранением фокуса при `detail === 0`; проверить `cd desktop && npm run build`.
- [x] 3.3 Добавить в `desktop/app/globals.css` локальные `.levels`, `button.level`, `.level[aria-pressed="true"]`, `button.level:hover`, `button.level:focus-visible`, `button.level:disabled` в текущей палитре, не задевая `.message`, `.copy`, `button.export`, `.warmup`, `button.topic`; проверить `cd desktop && npm run build` и визуально шапку в узком окне вместе с «Скачать .md» и «Новый разговор».

## 4. E2E и итоговые проверки

- [x] 4.1 Добавить в `e2e/buddy-recording.spec.ts` тест `[SD-016][SD-017]`: ход 1 по Space (`X-E2E-Level: simple`, ответ `That sounds great!`), переключение на «Сложный» кликом мышью (фокус снят, 2 реплики на месте, число POST не выросло, Space запускает запись), ход 2 (`X-E2E-Level: complex`, развёрнутый ответ, первые 2 реплики на месте), повторный клик по активной «Сложный» (фокус снят, состояние и число POST не меняются), переключение на «Простой» с клавиатуры (focus + Enter сохраняет фокус и меняет `aria-pressed`), ход 3 (`X-E2E-Level: simple`, короткий ответ, 6 реплик в правильном порядке), проверка соседства `.levels` и `button.export` в шапке; число POST собирать через `page.on('request', ...)` с фильтром `POST /v1/turns` без `page.route` поверх Go-fake, а разобранный сервером уровень — через заголовок `X-E2E-Level` от `e2eFakeAI` (Playwright в Electron не отдаёт тело multipart из события `request` без перехвата); `closeBuddy(app, "SD-016-SD-017")`, временные файлы в scratch-каталоге с удалением `maxRetries: 5, retryDelay: 200`; проверить `cd e2e && npm test`.
- [x] 4.2 Проверить покрытие до синхронизации: `cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md --spec ../openspec/changes/speech-complexity/specs/spoken-dialogue/spec.md` и `node --test spec-coverage.test.mjs`, а также `openspec validate --all --strict`.
- [x] 4.3 Финальная регрессия: `cd server && go vet ./... && go test ./... && go test -tags e2e ./...`, `cd server && go test -tags groq_smoke -run '^$' ./...`, `cd desktop && npm run test:policy && npm run build`, `cd e2e && npm test`; убедиться, что `SD-001`–`SD-015` не затронуты, `desktop/main/*`, `permission-policy.ts`, копирование, экспорт и первая тема не менялись; перед коммитом откатить патч `desktop/package-lock.json` (`git checkout -- desktop/package-lock.json`).

## Workflow follow-up

- Синхронизировать дельту в основную спеку, архивировать изменение и выполнить `cd e2e && npm run check:spec` без второго `--spec`.
