//go:build e2e

package main

import (
	"context"
	"encoding/binary"
	"hash/fnv"
	"math"
)

func (ai *e2eFakeAI) Speak(_ context.Context, text string) ([]byte, error) {
	return synthesizeSpeechWAV(text), nil
}

func synthesizeSpeechWAV(text string) []byte {
	const sampleRate = 16000
	durationMs := 2000 + len(text)*10
	if durationMs > 8000 {
		durationMs = 8000
	}
	sampleCount := sampleRate * durationMs / 1000
	dataSize := sampleCount * 2
	wav := make([]byte, 44+dataSize)

	copy(wav[0:4], "RIFF")
	binary.LittleEndian.PutUint32(wav[4:8], uint32(36+dataSize))
	copy(wav[8:12], "WAVE")
	copy(wav[12:16], "fmt ")
	binary.LittleEndian.PutUint32(wav[16:20], 16)
	binary.LittleEndian.PutUint16(wav[20:22], 1)
	binary.LittleEndian.PutUint16(wav[22:24], 1)
	binary.LittleEndian.PutUint32(wav[24:28], sampleRate)
	binary.LittleEndian.PutUint32(wav[28:32], sampleRate*2)
	binary.LittleEndian.PutUint16(wav[32:34], 2)
	binary.LittleEndian.PutUint16(wav[34:36], 16)
	copy(wav[36:40], "data")
	binary.LittleEndian.PutUint32(wav[40:44], uint32(dataSize))

	hash := fnv.New32a()
	hash.Write([]byte(text))
	baseFrequency := 180 + float64(hash.Sum32()%120)
	const fadeSamples = 160
	for index := 0; index < sampleCount; index++ {
		t := float64(index) / sampleRate
		envelope := 1.0
		if index < fadeSamples {
			envelope = float64(index) / fadeSamples
		}
		if remaining := sampleCount - index; remaining < fadeSamples {
			envelope = float64(remaining) / fadeSamples
		}
		wobble := 0.8 + 0.2*math.Sin(2*math.Pi*5*t)
		value := 8000 * envelope * wobble * math.Sin(2*math.Pi*baseFrequency*t+2*math.Sin(2*math.Pi*3*t))
		binary.LittleEndian.PutUint16(wav[44+index*2:], uint16(int16(value)))
	}
	return wav
}
