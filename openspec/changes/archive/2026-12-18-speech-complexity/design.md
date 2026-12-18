# Design

## Context

Смотри proposal.md — Why. Сейчас `POST /v1/turns` (`server/turns.go`) принимает multipart-поля `audio` и `history`, вызывает `TurnAI.Reply(ctx, history, transcript)`, а `server/groq.go` использует один зашитый системный промпт «…reply briefly with a conversational question or comment». Fake-режим (`server/e2e_ai_fake.go`, сборка `-tags e2e`) всегда распознаёт `"I like to practice English"` и отвечает `"I remember your English practice."` для истории из двух реплик, иначе `"That sounds great!"`. Клиент (`desktop/app/page.tsx`) собирает `FormData` в `sendTurn` и хранит `messages`, `failedTurn`, `topicIndex`, `copiedIndex` в состоянии React; шапка уже содержит `.header-actions` с flex и переносом.

## Goals / Non-Goals

**Goals:**
- Переключать сложность речи в начатом разговоре без потери истории, темы и обратной связи по копированию.
- Передавать режим на сервер минимальным обратно совместимым расширением `/v1/turns`.
- Различить стиль ответа в Groq (два промпта) и детерминированно проверить различие в E2E без ключей и реального API.

**Non-Goals:**
- Новые эндпоинты, хранение настроек между запусками, дополнительные уровни сложности.
- Изменение копирования, экспорта, первой темы, записи, `desktop/main/*`, `permission-policy.ts`.
- Автоматическая проверка качества лексики живого Groq (проверяется вручную по чек-листу).

## Decisions

**Контракт запроса.** Опциональное multipart-поле `complexity` со значениями `simple` и `complex`. Отсутствие поля = `simple` (обратная совместимость: старые клиенты и тесты `SD-001`–`SD-015` не меняются). Дубль поля → `400 {"code":"invalid_request"}`; пустое или иное значение (а также поле не в multipart) → `400 {"code":"invalid_complexity"}` до вызова AI. В `turns.go` вводятся тип/константы уровня (`levelSimple = "simple"`, `levelComplex = "complex"`), `parseTurn` возвращает уровень вместе с audio/history, а `TurnAI.Reply` получает параметр `level string` — компилятор выявит все реализации и вызовы (`fakeAI`, `Groq`, `e2eFakeAI`, `groq_smoke_test.go`).

**Промпты Groq.** В `groq.go` два английских системных промпта, оба запрещают исправлять/объяснять ошибки пользователя и требуют продолжать беседу на английском:
- `simple`: короткие ответы в 1–2 предложения с повседневной, самой частой лексикой и простым вопросом/репликой по теме;
- `complex`: более разнообразная лексика и более сложные конструкции, оставаясь на ту же тему, с вовлекающим вопросом/репликой.
История, transcript, модель и JSON-формат запроса не меняются — различается только system-message.

**Fake-режим.** В `e2e_ai_fake.go` сначала сохраняется существующая ветка `retryTest`. Затем для `complex` возвращается детерминированный развёрнутый ответ (например, `"Practising English regularly opens up a wealth of opportunities — what kinds of conversations do you enjoy most?"`) независимо от истории; для `simple` (и отсутствия поля) — прежняя логика (`I remember your English practice.` при истории из двух реплик, иначе `That sounds great!`). Так `SD-001`–`SD-015` остаются зелёными, а один и тот же распознанный вопрос даёт разные ответы по режиму.

**Go-тесты.** `turns_test.go`: `fakeAI` запоминает `level`; проверяются отсутствие поля → `simple`, `simple`/`complex` доходят до AI, пустое/недопустимое значение и дубль поля → 400 без вызовов AI. `groq_test.go`: два подтеста `Reply` для `simple`/`complex` — system-промпты различаются и содержат требования режима, история/transcript/роли идентичны. Новый `e2e_ai_fake_test.go` с `//go:build e2e`: при одинаковых history/transcript (длины 0 и 2) ответы `simple` и `complex` различаются, `simple` сохраняет прежние ответы. `groq_smoke_test.go` имеет build-тег `groq_smoke`; в нём обновляется вызов `Reply(..., levelSimple)`, компиляция проверяется `go test -tags groq_smoke -run '^$' ./...`, а сам smoke-тест по-прежнему требует `GROQ_API_KEY` и без него пропускается.

**Клиент и состояние.** В `desktop/app/page.tsx`: `complexity: 'simple' | 'complex'` (по умолчанию `simple`), `FailedTurn` получает поле `complexity`, `sendTurn(audio, history, level)` добавляет `form.append('complexity', level)` (для обычного хода — текущий `complexity`, для «Повторить» — сохранённый в `failedTurn`). Переключение меняет только `setComplexity`: `messages`, `failedTurn`, `topicIndex`, `copiedIndex` не очищаются и не сбрасываются, сетевых запросов нет. Клик по уже активной кнопке — no-op по состоянию, но всё равно снимает фокус при `event.detail > 0`. В `startNewConversation()` `complexity` сбрасывается в `simple`. Во время хода (`status !== 'ready'`) обе кнопки уровня `disabled`.

**UI и доступность.** Segmented control всегда виден в `<header>` внутри `.header-actions`: `<div className="levels" role="group" aria-label="Сложность речи">` с двумя `<button type="button" className="level" aria-pressed={...}>` — «Простой» и «Сложный». Условные «Скачать .md» и «Новый разговор» остаются рядом в том же flex-контейнере с `gap` и переносом, поэтому в узком окне элементы не перекрываются. В `desktop/app/globals.css` добавляются локальные `.levels`, `button.level`, `.level[aria-pressed="true"]`, `button.level:hover`, `button.level:focus-visible`, `button.level:disabled` в текущей палитре; `.message`, `.copy`, `button.export`, `.warmup`, `button.topic` не меняются.

**Фокус и push-to-talk.** В обработчике кнопки уровня `if (event.detail > 0) event.currentTarget.blur()` — клик мышью (включая клик по уже активной кнопке) снимает фокус, после чего Space сразу запускает запись; при активации с клавиатуры (`detail === 0`) фокус остаётся на кнопке, `aria-pressed` и режим меняются. Это то же правило, что у копирования, экспорта и темы.

**E2E-проверка.** В `e2e/buddy-recording.spec.ts` новый тест `[SD-016][SD-017]` использует реальные Go-fake и `launchBuddy` без `page.route` поверх `/v1/turns`: число POST считается через `page.on('request', ...)` с фильтром `POST /v1/turns`. Playwright в Electron не отдаёт тело multipart-запроса из события `request` без перехвата, поэтому разобранное сервером поле `complexity` подтверждается заголовком `X-E2E-Level` от Go-fake (по аналогии с `X-E2E-History`; наблюдатель `turnLevelObserver` в `turns.go`, метод `turnLevel()` в `e2eFakeAI`). Сценарий: ход 1 по Space (`X-E2E-Level: simple`) → `I like to practice English` / `That sounds great!`; переключение на «Сложный» кликом мышью → фокус снят, история из 2 реплик на месте, число POST не выросло, Space запускает запись; ход 2 → `X-E2E-Level: complex`, развёрнутый ответ fake, первые 2 реплики на месте; повторный клик по уже активной «Сложный» → состояние и число POST не меняются, фокус снят; переключение на «Простой» с клавиатуры (`focus + Enter`) → фокус остаётся на кнопке, `aria-pressed` меняется; ход 3 → `X-E2E-Level: simple`, короткий ответ, 6 реплик в правильном порядке. `closeBuddy(app, "SD-016-SD-017")`, временные файлы только в scratch-каталоге, удаление `rm(..., { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })`. Всё детерминировано на Windows и Ubuntu 22.04 CI под `xvfb-run`.

**Ручной чек-лист живого Groq** (качество лексики fake не проверяет):
1. Запустить сервер с реальным `GROQ_API_KEY` (без `-tags e2e`) и окно Buddy.
2. Задать вопрос в простом режиме → короткие 1–2 фразы, повседневная лексика, ошибки не исправляются.
3. В том же разговоре переключить «Сложный» → история видна; задать тот же вопрос → ответ длиннее/лексически разнообразнее на ту же тему.
4. Переключить обратно «Простой» → снова короткий ответ, история сохранена.
5. Перезапустить окно → режим по умолчанию `simple`; запрос без поля `complexity` ведёт себя как простой режим.

## Risks / Trade-offs

- [Изменение сигнатуры `TurnAI.Reply` затрагивает тесты и smoke-тест] → компилятор указывает все места; `groq_smoke_test.go` обновляется и компилируется отдельной проверкой с тегом `groq_smoke`.
- [LLM может не выдержать стиль на 100%] → промпты явно разделяют длину/лексику; в CI проверяется детерминированный fake, качество Groq — по ручному чек-листу.
- [Переключение во время записи/ожидания] → кнопки `disabled` при `status !== 'ready'`; выбранный режим фиксируется в `failedTurn` при сбое.
- [Рост ширины шапки] → `.header-actions` уже flex с `gap` и `flex-wrap`, segmented control компактный, локальные стили `button.level`; проверяется визуально в узком окне.
- [CI `npm run check:spec` до синхронизации] → `node spec-coverage.mjs` запускается с двумя `--spec`, после архивации достаточно `npm run check:spec`.
- [На Windows `next build` обновляет `desktop/package-lock.json`] → перед коммитом откатывать `git checkout -- desktop/package-lock.json`; `npm ci`/`npm install` в `desktop/` не запускаются.
