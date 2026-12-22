package stream

import (
	"bytes"
	"errors"
	"fmt"
)

// aacFrame is how many samples one AAC frame holds at the core sample rate.
const aacFrame = 1024

// AudioFormat describes AAC frames. Config is the AudioSpecificConfig.
type AudioFormat struct {
	Codec    string `json:"codec"`
	Rate     int    `json:"rate"`
	Channels int    `json:"channels"`
	Config   []byte `json:"config"`
}

var aacRates = [...]int{96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350}

func parseAudioConfig(asc []byte) (*AudioFormat, error) {
	if len(asc) < 2 {
		return nil, errors.New("AAC 配置损坏")
	}
	b := &bitReader{data: asc}
	object := b.bits(5)
	index := b.bits(4)
	if index >= uint(len(aacRates)) {
		return nil, fmt.Errorf("不支持的 AAC 采样率编号 %d", index)
	}
	channels := int(b.bits(4))
	switch channels {
	case 0:
		channels = 2
	case 7:
		channels = 8
	}
	return &AudioFormat{
		Codec:    fmt.Sprintf("mp4a.40.%d", object),
		Rate:     aacRates[index],
		Channels: channels,
		Config:   bytes.Clone(asc),
	}, nil
}
