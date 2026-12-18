# Tasks

## 1. Предложение темы в клиенте

- [x] 1.1 В `desktop/app/page.tsx` добавить статичный массив из 10–12 коротких английских вопросов уровня A2–B1, состояние `topicIndex: number | null` и обработчик с фиксированным циклом (`topicIndex === null ? 0 : (topicIndex + 1) % questions.length`), без `Math.random()`; проверить `cd desktop && npm run build`.
- [x] 1.2 Отрисовать блок темы только при `messages.length === 0`: заголовок «Вопрос для разминки», `<p lang="en">…</p>` с вопросом, кнопку `type="button"` с локальным классом `topic` и `aria-label` («Предложить тему для разминки» / «Предложить другой вопрос»), меняющую текст «Предложить тему» → «Другой вопрос» после первого показа; в `desktop/app/globals.css` добавить стили `button.topic` и блока темы, не конфликтующие с `.empty`, `.waiting` и уведомлениями, не меняя `.message` и `.message.buddy`; проверить `cd desktop && npm run build` и визуально пустое состояние, узкое окно и статус ожидания.
- [x] 1.3 Реализовать правило фокуса кнопки темы (blur при `event.detail > 0`, сохранение фокуса при `detail === 0`) и сброс `topicIndex` в `null` в `startNewConversation()`; убедиться, что тема не попадает в `messages`, `history` запроса `/v1/turns` и экспорт `.md`, а запись со своей темы (Space и «Записать») работает при показанной теме; проверить `cd desktop && npm run build`.

## 2. Сквозная проверка

- [x] 2.1 Добавить в `e2e/buddy-recording.spec.ts` E2E-тест `[SD-013][SD-014][SD-015]`: в пустом диалоге блок темы и кнопка «Предложить тему» без вопроса; по клику появляется вопрос на английском (`lang="en"`) и кнопка «Другой вопрос»; минимум два переключения подряд дают вопросы, отличные от непосредственно предыдущих; после клика мышью по кнопке темы фокус снят и Space сразу запускает запись; запись со своей темы при показанной теме (через `page.route('**/v1/turns', ...)`) отправляет пустую `history` (`[]`) без текста вопроса, после успешного хода блок темы скрыт; экспорт `.md` через `will-download`-хук в scratch-каталог не содержит текста вопроса; после `page.reload()` блок снова в состоянии «Предложить тему»; проверить `cd e2e && npm test` (на Ubuntu CI — `xvfb-run -a npm test`).
- [x] 2.2 Проверить соответствие ID сценариев до синхронизации: `cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md --spec ../openspec/changes/first-topic/specs/spoken-dialogue/spec.md` и `node --test spec-coverage.test.mjs`; убедиться, что `[SD-013]`, `[SD-014]`, `[SD-015]` распознаны и покрытие полное, а также что `openspec validate --all --strict` проходит.

## 3. Регрессия и итог

- [x] 3.1 Прогнать `cd desktop && npm run test:policy`, `cd desktop && npm run build` и полный `cd e2e && npm test`; убедиться, что `SD-001`–`SD-012` не затронуты, Go-сервер, `desktop/main/*` и `desktop/main/permission-policy.ts` не изменены, логика копирования/экспорта не менялась; перед коммитом откатить патч `desktop/package-lock.json` от `next build` (`git checkout -- desktop/package-lock.json`).

## Workflow follow-up

- Синхронизировать дельту в основную спеку, архивировать изменение и выполнить `cd e2e && npm run check:spec` без второго `--spec`.
