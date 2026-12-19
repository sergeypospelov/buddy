# Design

## Context

Итоговый разбор содержит исходную цитату, исправление и объяснение каждой ошибки. Следующее улучшение превращает эту ошибку в локальную практическую сессию поверх истории разговора.

## Decisions

Добавляется необязательный `exerciseAI`:
- `CreateExercise(ctx, history, error) (ExerciseResult, error)`;
- `ExerciseFeedback(ctx, exercise, answer) (ExerciseFeedbackResult, error)`.

`ExerciseResult`: `{title, prompt, targetCategory, hint}`. `ExerciseFeedbackResult`: `{feedback, passed, suggestion}`.

POST `/v1/exercises` принимает `{history, error:{quote,correction,explanation}}`. Тело до 300 КиБ, история валидируется теми же правилами, поля ошибки непустые и до 2000 символов. `POST /v1/exercises/feedback` принимает `{exercise:{title,prompt,targetCategory,hint},answer}`. Answer непустой до 16 КиБ, exercise поля непустые и ограничены. Оба endpoint возвращают общие ошибки `400 invalid_request`, `413 request_too_large`, `429`, `504`, `502`.

Groq генерирует короткое английское упражнение и русскую подсказку. E2E-фейк распознаёт category as tense по тексту «went/goed» и выдаёт prompt «Расскажите, что вы делали вчера, используя прошедшее время». Feedback проверяет наличие прошедшего времени: если ответ содержит «went» или «did», сообщает что цель выполнена; иначе просит исправить и повторить. Сервер отвечает только текстом панели, не изменяя основной ход.

UI у каждой ошибки в review-panel показывает кнопку «Упражнение». Нажатие отправляет `/v1/exercises`, сохраняет упражнение и показывает заголовок/промпт/подсказку. Чтобы дать ответ, UI использует обычную запись Buddy; next transcript can be fed via a dedicated input? Acceptance requires user answer, but existing app only voice. We can add text area for exercise answer and button «Отправить ответ» POST feedback. It does not create dialogue turn. Repeat keeps same exercise and sends another feedback. The next attempt uses same `/v1/exercises/feedback` payload. Buttons disabled during request.

## Risks

- Упражнение уводит от основного диалога → основная лента не меняется, обратная связь живёт отдельно в панели упражнения.
- Повторная попытка создаёт новое упражнение → exercise state remains until new conversation or new exercise selection.
- Модель не относится к трудности → prompt and fake use targetCategory/quote/correction to keep feedback on the selected error.
