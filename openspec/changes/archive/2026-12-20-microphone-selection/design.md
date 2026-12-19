# Design

## Решение

Список устройств берётся через `enumerateDevices`, а `getUserMedia` использует выбранный `deviceId`. Имена и список обновляются после разрешения и смены устройств. Шкала из [microphone-level](../../../specs/microphone-level/spec.md) получает тот же поток.
