# Design

## Context

Смотри proposal.md — Why. Сейчас `POST /v1/turns` (`server/turns.go`) принимает multipart-поля `audio`, `history` и опциональное `complexity` (`simple`/`complex`), вызывает `TurnAI.Reply(ctx, history, transcript, level)`, а `server/groq.go` собирает системный промпт через `systemPrompt(level)`. Fake-режим (`server/e2e_ai_fake.go`, сборка `-tags e2e`) всегда распознаёт `"I like to practice English"` и отвечает по уровню/истории, отдавая `X-E2E-History` и `X-E2E-Level`. Клиент (`desktop/app/page.tsx`) хранит `messages`, `failedTurn`, `topicIndex`, `copiedIndex`, `complexity`; в шапке `.header-actions` расположены `.levels` и условные кнопки экспорта/нового разговора. В `desktop/public/brand/` есть только `bear.webp` и `buddy.svg`.

## Goals / Non-Goals

**Goals:**
- Три персонажа: «Buddy» (по умолчанию), «Бариста», «Преподаватель» — с разными именами, описаниями, локальными аватарами и системными промптами.
- Имя и аватар выбранного персонажа видны в диалоге; смена персонажа в начатом разговоре не очищает историю и сохраняет автора/аватар уже отправленных реплик.
- Обратная совместимость: при отсутствии `persona` сервер ведёт себя как `buddy`, все сценарии `SD-001`–`SD-017` и их тесты продолжают проходить.

**Non-Goals:**
- Внешние ассеты, загрузка аватаров по сети, новые зависимости, настройки персонажей между запусками.
- Изменения `desktop/main/*`, `permission-policy.ts`, логики записи, копирования, первой темы (кроме подписи/aria-label автора), соседних сценариев.

## Decisions

**Контракт запроса.** Опциональное multipart-поле `persona` со значениями `buddy`, `barista`, `teacher` (константы `personaBuddy`, `personaBarista`, `personaTeacher`). Отсутствие поля → `buddy`. Дубль поля → `400 {"code":"invalid_request"}`; пустое, неизвестное или длиннее `maxPersona = 32` → `400 {"code":"invalid_persona"}` до вызова AI. `parseTurn` возвращает `(audio, history, level, persona, err)`. `TurnAI.Reply` получает пятый параметр: `Reply(ctx, history, transcript, level, persona string)` — компилятор выявит все реализации и вызовы (`fakeAI`, `Groq`, `e2eFakeAI`, `e2e_ai_fake_test.go`, `groq_smoke_test.go`).

**Композиция системного промпта.** В `groq.go` `systemPrompt(persona, level)` собирает строку из трёх частей:
- `base`: «You are a friendly conversational English practice partner. Continue the conversation naturally in English. Do not correct or explain the user's English.» — фраза `"do not correct"` присутствует для всех ролей и уровней, поэтому существующий ассерт `server/groq_test.go` остаётся валидным;
- `personaPrompt(persona)`: `buddy` — универсальный дружелюбный собеседник (как раньше); `barista` — играет бариста в кафе, принимает заказ, уточняет детали (размер, молоко, добавки), остаётся в роли; `teacher` — преподаватель разговорного английского, предлагает отработать полезную фразу и даёт образец для повторения, **не исправляя и не объясняя ошибки** пользователя;
- `levelPrompt(level)`: `simple` — одна-две короткие фразы, повседневная лексика; `complex` — более разнообразная лексика и сложные конструкции по той же теме.
Модель, transcript, история и JSON-формат запроса не меняются.

**Fake-режим.** В `e2e_ai_fake.go` порядок `Reply`: сначала существующая ветка `retryTest` (возвращает те же ошибки) и `empty` в `Transcribe`; затем запоминаются `lastHistory`, `lastLevel`, `lastPersona`; **ветки `barista` и `teacher` срабатывают до проверки `levelComplex`** и возвращают детерминированные ответы (`"Welcome to the café! What would you like to order?"` и `"Great! Let's practise that phrase together — try saying: 'I'd like a coffee, please.'"`); для `buddy` (и отсутствия поля) сохраняется прежняя логика: `complex` → `complexFakeReply`, история из двух реплик → `"I remember your English practice."`, иначе `"That sounds great!"`. Так `SD-001`–`SD-017` и `retryTest`/`empty` не меняются, а на один и тот же вход персонажи дают разные ответы.

**Наблюдатель E2E.** В `turns.go` добавляется `turnPersonaObserver interface { turnPersona() string }`, и только при его реализации AI обработчик выставляет `X-E2E-Persona` (по аналогии с `X-E2E-Level`/`X-E2E-History`). Реализация `turnPersona()` есть только у `e2eFakeAI` в файле с `//go:build e2e`; `Groq` и обычная сборка интерфейс не реализуют, лишние заголовки не появляются.

**Go-тесты.** `turns_test.go`: `fakeAI` запоминает `persona`; отсутствие поля → `buddy`; передача всех трёх значений; смешанные пары `complex+barista` и `simple+teacher`; пустое/неизвестное/длинное значение → 400 `invalid_persona`, дубль → 400 `invalid_request` без вызова AI. `groq_test.go`: матрица 3×2 (персонаж × уровень) — промпты различаются, содержат `"do not correct"`, правила уровня (`short`/`everyday`/`vocabulary` или `varied`/`sophisticated`/`same topic`) и маркеры роли (`barista`/`coffee`/`order`, `teacher`/`practise`/`phrase`), история/transcript/роли идентичны. `e2e_ai_fake_test.go`: `TestE2EFakeLevelReplies` обновляется под `personaBuddy`; добавляется проверка ответов `buddy`/`barista`/`teacher` на одинаковом входе при длине истории 0 и 2. `groq_smoke_test.go` (build-тег `groq_smoke`) получает `personaBuddy` и компилируется проверкой с тегом.

**Клиент, состояние и авторство.** В `desktop/app/page.tsx`:
- `type PersonaId = 'buddy' | 'barista' | 'teacher'`, статичная таблица `personas`: `buddy` — «Buddy», `/brand/bear.webp`, «друг-собеседник для повседневных тем»; `barista` — «Бариста», `/brand/barista.svg`, «заказ в кафе»; `teacher` — «Преподаватель», `/brand/teacher.svg`, «отработка полезных фраз».
- `Message = { role; text; speaker?: string; speakerAvatar?: string }`; при добавлении ответа buddy `speaker`/`speakerAvatar` берутся из параметра `personaId`, переданного в `sendTurn` (а не из текущего состояния `persona`), чтобы ответ и «Повторить» для `FailedTurn` сохраняли исходного автора.
- `sendTurn(audio, history = messages, level = complexity, personaId = persona)` добавляет `form.append('persona', personaId)`; `FailedTurn` получает поле `persona`; «Повторить» передаёт `failedTurn.complexity` и `failedTurn.persona`.
- `buildConversationMarkdown()` использует `message.speaker ?? 'Buddy'` для buddy-реплик; заголовок остаётся `# Разговор с Buddy`. Для Buddy экспорт по-прежнему `## Вы` / `## Buddy` (`SD-011`/`SD-012` не ломаются); при смене персонажа старые блоки сохраняют прежнего автора, новые получают имя нового персонажа.
- `aria-label` кнопки копирования: «Скопировать ответ Buddy» для Buddy (совместимо с `SD-009`/`SD-010`), для остальных — «Скопировать ответ <имя>». Текст ожидания — «Ждём ответ <имя>…» (для Buddy — «Ждём ответ Buddy…»).
- Переключение персонажа меняет только `persona`, не очищает `messages`, `failedTurn`, `topicIndex`, `copiedIndex` и не отправляет запросов; `startNewConversation()` сбрасывает `persona` в `buddy` вместе с `complexity` и `topicIndex`.
- Карточки `disabled={status !== 'ready'}`; клик мышью (`event.detail > 0`) всегда снимает фокус (в том числе по уже активной карточке), активация с клавиатуры (`detail === 0`) оставляет фокус — Space сразу после клика запускает запись.

**UI и CSS.** Под `<header>` отдельной полосой (вне `.header-actions`, чтобы не перегружать шапку с `.levels`, `button.export` и «Новый разговор»): `.persona-picker` (`role="group" aria-label="Собеседник"`) с карточками `<button type="button" className="persona" aria-pressed=...>` — внутри `<img src=... alt="" width=... height=...>`, имя и описание. `.current-persona` с аватаром, именем и описанием выбранного персонажа ставится перед `.warmup`/лентой (это сохраняет соседний селектор `.warmup + .waiting` в `globals.css`). В `.message.buddy .label` добавляется мини-аватар (`message.speakerAvatar`) и имя (`message.speaker ?? 'Buddy'`). В `globals.css` добавляются только локальные `.persona-picker`, `button.persona` (`[aria-pressed="true"]`, `:hover:not(:disabled)`, `:focus-visible`, `:disabled`), `.current-persona`, `.label` с мини-аватаром; при необходимости уменьшается верхний отступ `.warmup`, чтобы пустой экран не уезжал вниз. `.message`, `.copy`, `button.export`, `.warmup + .waiting`, `.header-actions`, `.levels` не ломаются.

**Аватары.** Новые `desktop/public/brand/barista.svg` и `desktop/public/brand/teacher.svg` — минимальные плоские SVG в палитре `#3e5b4b`, без `<script>`, внешних URL и шрифтов; выводятся через `<img>` (как существующий логотип) со статическим экспортом Next.js и отдаются Go `FileServerFS` с того же `BUDDY_ORIGIN`; `permission-policy.ts` и `main.ts` не меняются.

**E2E-проверка.** В `e2e/buddy-recording.spec.ts` новый тест `[SD-018][SD-019][SD-020]` использует реальные Go-fake и `launchBuddy` без `page.route` поверх `/v1/turns`: число POST считается через `page.on('request', ...)` с фильтром `POST /v1/turns`, выбранный сервером персонаж подтверждается заголовком `X-E2E-Persona` от `e2eFakeAI`. Проверяются 3 карточки с разными именами, непустыми описаниями, разными `src` и загруженными изображениями (`complete && naturalWidth > 0`, для SVG заданы width/height). Сценарий: ход 1 по Space (`X-E2E-Persona: buddy`, `That sounds great!`); клик мышью по «Бариста» (фокус снят, `aria-pressed`, лишних POST нет, 2 реплики и авторы сохранены, в диалоге видна «Бариста» с аватаром, Space сразу запускает запись); ход 2 (`barista`, ответ баристы, 4 реплики); повторный клик по активной «Бариста» (без сброса и лишних POST, фокус снят); переключение на «Преподавателя» с клавиатуры (`focus + Enter` сохраняет фокус и меняет `aria-pressed`); ход 3 (`teacher`, ответ преподавателя, 6 реплик в порядке); экспорт `.md` через существующие `hookDownload`/`waitDownload` (в файле `## Вы`, `## Buddy`, `## Бариста`, `## Преподаватель`, порядок сохранён); `closeBuddy(app, "SD-018-SD-019-SD-020")`, временные файлы в scratch-каталоге с удалением `maxRetries: 5, retryDelay: 200`.

**Ручной чек-лист живого Groq** (fake не проверяет качество реальных ответов):
1. Запустить сервер с реальным `GROQ_API_KEY` (без `-tags e2e`) и окно Buddy.
2. Выбрать «Бариста» и сказать/записать «Let's practise ordering coffee» → ответ принимает заказ в роли бариста (уточняет заказ/детали), ошибки не исправляются.
3. Переключить на «Преподаватель» в том же разговоре и повторить ту же фразу → ответ предлагает отработать фразу и даёт образец для повторения, история сохранена, ошибки не разбираются.
4. Проверить оба уровня сложности у обоих персонажей: «Простой» — короче и проще, «Сложный» — разнообразнее по той же теме.
5. Проверить экспорт `.md`: у Buddy заголовок `# Разговор с Buddy` и `## Buddy` не изменились, реплики Баристы/Преподавателя подписаны их именами; после «Новый разговор» выбран снова Buddy.

## Risks / Trade-offs

- [Изменение сигнатуры `TurnAI.Reply` и `parseTurn` затрагивает тесты, fake и smoke] → компилятор указывает все места; `groq_smoke_test.go` проверяется `go vet -tags groq_smoke ./...` и `go test -tags groq_smoke -run '^$' ./...`.
- [Новые подписи/аватары в ленте могут задеть существующие E2E-селекторы и экспорт] → для Buddy сохраняются `## Buddy`, `aria-label` «Скопировать ответ Buddy» и текст ожидания; ленточные проверки используют `.message` и подстроки; новые подписи проверяются отдельным тестом.
- [Рост ширины/высоты шапки] → выбор персонажа вынесен в отдельную полосу под `<header>` с `flex-wrap`, `.header-actions` и `.levels` не меняются; `.current-persona` перед лентой, селектор `.warmup + .waiting` сохранён.
- [Роль преподавателя и запрет исправлять ошибки] → промпт преподавателя моделирует фразу для отработки, но сохраняет общий запрет «do not correct»; это проверяется тестом.
- [SVG-аватары и sandbox/статический экспорт] → файлы лежат в `public/brand/`, выводятся через `<img>`, без скриптов и внешних ссылок; CSP/разрешения не меняются.
- [Двойной `--spec` до синхронизации и патч `desktop/package-lock.json`] → `spec-coverage.mjs` запускается с двумя `--spec`, после архивации — `npm run check:spec`; патч lockfile откатывается перед коммитом, `npm ci`/`npm install` в `desktop/` не запускаются.
