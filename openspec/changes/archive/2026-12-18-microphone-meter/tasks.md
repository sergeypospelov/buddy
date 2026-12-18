# Tasks

## 1. Клиент: анализ сигнала и жизненный цикл шкалы

- [x] 1.1 В `desktop/app/page.tsx` добавить ref-ы и единые идемпотентные хелперы запуска/остановки шкалы: использовать существующий `MediaStream` из `getUserMedia`, создать `AudioContext`, `createMediaStreamSource(stream)`, `AnalyserNode` (`fftSize = 512`, `getFloatTimeDomainData`), не подключать анализатор к `destination`; расчёт RMS с порогом, логарифмической шкалой dBFS (`-55..-3 dB → 0..1`) и сглаживанием (быстрая атака, спад к 0 за ~0.3–0.6 с) только по реальным данным; обновлять визуал через `ref` и `requestAnimationFrame`, `aria-valuenow`/`data-level` — с троттлингом ~10 Гц, без `setState` на каждый кадр.
- [x] 1.2 Реализовать `stopMeter()` с немедленным сбросом DOM (`scaleX(0)`, `data-state="idle"`, `data-level="0"`, `aria-valuenow="0"`), защитой от гонок rAF/`resume()` через токен/флаг активности, снятием `track.onended`, `disconnect()` и `ctx.close()`; вызывать во всех путях завершения: `onstop`, `onerror`, `cancelRecording`, исключение после `getUserMedia` (с остановкой треков), cleanup `useEffect` при размонтировании; при `track.onended` во время записи сразу гасить уровень в 0.
- [x] 1.3 Обернуть создание/запуск Web Audio в `try/catch`, вызывать `resume()` без блокировки записи; при отсутствии `AudioContext` или ошибке/`suspended` оставлять шкалу в `0`/`idle`, не прерывая запись и отправку `POST /v1/turns`; существующие `notice` и логика отправки/истории/`complexity`/`persona` не меняются; проверить `cd desktop && npm run test:policy && npm run build`.

## 2. UI, доступность и стили шкалы

- [x] 2.1 В `desktop/app/page.tsx` встроить в `<footer>` постоянный контейнер шкалы фиксированной ширины: `role="meter"`, `aria-label="Уровень микрофона"`, `aria-valuemin="0"`, `aria-valuemax="100"`, `aria-valuenow`, `data-state`, `data-level`; внутреннее заполнение `aria-hidden="true"`, без `aria-live`, `tabIndex` и перехвата `Space`; в покое и после завершения — `data-state="idle"`/`aria-valuenow="0"`, во время записи (включая паузу) — `data-state="recording"`.
- [x] 2.2 В `desktop/app/globals.css` добавить локальные стили дорожки и заполнения (сплошная полоса, `transform: scaleX`, приглушённая пустая дорожка в покое, плавные переходы без влияния на layout); проверить вёрстку `footer` в узком окне: перенос и отсутствие перекрытий с кнопками записи/повтора и подсказкой, при этом `header`, `.header-actions`, `.levels`, `.persona-picker`, `.current-persona`, `.warmup`, `.message`, `.copy`, `button.export` не задеты; проверить `cd desktop && npm run build`.

## 3. E2E-проверка

- [x] 3.1 В `e2e/buddy-recording.spec.ts` добавить опциональный параметр пути к WAV в `launchBuddy()` (по умолчанию текущий `speech.wav`, `SD-001`–`SD-020` не меняются) и хелпер генерации PCM 16 kHz mono WAV через Node `Buffer` в scratch-каталоге (удаление в `finally`, без бинарных фикстур и ffmpeg).
- [x] 3.2 Добавить тест(ы) с `[SD-021][SD-022][SD-023]`: `[SD-021]` — тихий WAV (0.03) и громкий WAV (0.45), максимум `aria-valuenow` во время записи до остановки/POST, тихий `> 0`, громкий заметно выше тихого и не оба на 100%; `[SD-022]` — зацикленный WAV «громкий 0.8 с + тишина 1.5 с»: дождаться ненулевого уровня, затем падения почти до 0 (`<= 5`) при `data-state="recording"`, кнопке «Остановить и отправить» и `POST === 0`; проверить отсутствие имитации речи на тихом/отключённом микрофоне (silent WAV и/или `track.stop()` через `addInitScript`) и при отказе `getUserMedia` (шкала `0`/`idle`); `[SD-023]` — после остановки записи, отмены/ошибки `aria-valuenow="0"` и `data-state="idle"`, а POST уходит как обычно; считать POST через `page.on('request', ...)`, без `page.route` поверх `/v1/turns`, проверки через опрос устойчивых атрибутов; `closeBuddy` с ID теста.
- [x] 3.3 Запустить `cd e2e && npm test`; убедиться, что все существующие `SD-001`–`SD-020` и новый тест проходят.

## 4. Итоговые проверки

- [x] 4.1 Проверить покрытие до синхронизации: `cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md --spec ../openspec/changes/microphone-meter/specs/spoken-dialogue/spec.md` и `node --test spec-coverage.test.mjs`, а также `openspec validate --all --strict`.
- [x] 4.2 Финальная регрессия: `cd desktop && npm run test:policy && npm run build`, `cd e2e && npm test`; убедиться, что `server/*`, `desktop/main/*`, `permission-policy.ts`, зависимости, `SD-001`–`SD-020` и логика отправки/копирования/экспорта/тем/сложности/персонажей не изменялись; откатить патч `desktop/package-lock.json` от `next build` перед коммитом.

## Workflow follow-up

- Синхронизировать дельту в основную спеку, архивировать изменение и выполнить `cd e2e && npm run check:spec` без второго `--spec`.
