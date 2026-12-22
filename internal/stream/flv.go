package stream

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const (
	flvHeaderSize  = 9
	flvTagHeadSize = 11

	flvTagAudio = 8
	flvTagVideo = 9

	flvSoundAAC = 10
	flvVideoAVC = 7
)

// flvTag is one FLV tag. data excludes the tag header.
type flvTag struct {
	kind byte
	time int64 // milliseconds
	data []byte
}

type flvReader struct{ r *bufio.Reader }

func newFLVReader(r io.Reader) (*flvReader, error) {
	br := bufio.NewReaderSize(r, 1<<16)
	var header [flvHeaderSize]byte
	if _, err := io.ReadFull(br, header[:]); err != nil {
		return nil, fmt.Errorf("读取 FLV 头: %w", err)
	}
	if string(header[:3]) != "FLV" {
		return nil, errors.New("不是 FLV 数据")
	}
	offset := binary.BigEndian.Uint32(header[5:])
	if offset < flvHeaderSize {
		return nil, errors.New("FLV 头损坏")
	}
	if _, err := br.Discard(int(offset) - flvHeaderSize + 4); err != nil {
		return nil, fmt.Errorf("读取 FLV 头: %w", err)
	}
	return &flvReader{br}, nil
}

// next returns the next tag in a freshly allocated buffer.
func (f *flvReader) next() (flvTag, error) {
	var head [flvTagHeadSize]byte
	if _, err := io.ReadFull(f.r, head[:]); err != nil {
		return flvTag{}, err
	}
	size := int(head[1])<<16 | int(head[2])<<8 | int(head[3])
	// The fourth timestamp byte holds the high bits.
	time := uint32(head[7])<<24 | uint32(head[4])<<16 | uint32(head[5])<<8 | uint32(head[6])
	data := make([]byte, size+4)
	if _, err := io.ReadFull(f.r, data); err != nil {
		return flvTag{}, err
	}
	return flvTag{kind: head[0] & 0x1f, time: int64(time), data: data[:size]}, nil
}
