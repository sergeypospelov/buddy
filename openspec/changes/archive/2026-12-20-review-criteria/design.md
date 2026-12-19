# Design

## Решение

В ответе `POST /v1/review` дополнительный массив `criteria`. У каждого критерия есть `name` (`grammar`, `tenses`, `vocabulary`, `coherence`), `score` (0–10 или null), `example` и `explanation`. Если примера нет или он отсутствует в истории, оценка не выставляется.
