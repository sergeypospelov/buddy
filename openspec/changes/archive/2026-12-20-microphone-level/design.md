# Design

## Решение

Уровень рассчитывается по RMS реального потока записи через Web Audio API. AnalyserNode и AudioContext освобождаются после остановки; mute/ended/disabled не дают ненулевого показания.
