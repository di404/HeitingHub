package stream

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	videoTrackID = 1
	// videoTimescale matches FLV's millisecond timestamps.
	videoTimescale = 1000
)

type videoConfig struct {
	avcC          []byte
	width, height int
}

func (v *videoConfig) codec() string {
	return fmt.Sprintf("avc1.%02x%02x%02x", v.avcC[1], v.avcC[2], v.avcC[3])
}

// sample is one coded picture. duration and offset are in milliseconds.
type sample struct {
	data     []byte
	duration uint32
	offset   int32
	key      bool
}

// box builds an MP4 box from its payload parts.
func box(kind string, parts ...[]byte) []byte {
	size := 8
	for _, part := range parts {
		size += len(part)
	}
	out := make([]byte, 0, size)
	out = binary.BigEndian.AppendUint32(out, uint32(size))
	out = append(out, kind...)
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

func u32(values ...uint32) []byte {
	out := make([]byte, 0, 4*len(values))
	for _, v := range values {
		out = binary.BigEndian.AppendUint32(out, v)
	}
	return out
}

func u16(values ...uint16) []byte {
	out := make([]byte, 0, 2*len(values))
	for _, v := range values {
		out = binary.BigEndian.AppendUint16(out, v)
	}
	return out
}

var unityMatrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)

// initSegment describes a file holding one H.264 track.
func initSegment(v *videoConfig) []byte {
	entry := box("avc1", make([]byte, 6), u16(1), make([]byte, 16),
		u16(uint16(v.width), uint16(v.height)), u32(0x480000, 0x480000, 0), u16(1),
		make([]byte, 32), u16(0x18, 0xffff), box("avcC", v.avcC))
	stbl := box("stbl",
		box("stsd", u32(0, 1), entry),
		box("stts", u32(0, 0)), box("stsc", u32(0, 0)), box("stsz", u32(0, 0, 0)), box("stco", u32(0, 0)))
	dinf := box("dinf", box("dref", u32(0, 1), box("url ", u32(1))))
	trak := box("trak",
		box("tkhd", u32(3, 0, 0, videoTrackID, 0, 0, 0, 0), u16(0, 0, 0, 0), unityMatrix,
			u32(uint32(v.width)<<16, uint32(v.height)<<16)),
		box("mdia",
			box("mdhd", u32(0, 0, 0, videoTimescale, 0), u16(0x55c4, 0)),
			box("hdlr", u32(0, 0), []byte("vide"), make([]byte, 13)),
			box("minf", box("vmhd", u32(1, 0, 0)), dinf, stbl)))
	mvhd := box("mvhd", u32(0, 0, 0, 1000, 0, 0x10000), u16(0x0100, 0), u32(0, 0),
		unityMatrix, make([]byte, 24), u32(videoTrackID+1))
	mvex := box("mvex", box("trex", u32(0, videoTrackID, 1, 0, 0, 0)))
	return append(box("ftyp", []byte("iso5"), u32(0x200), []byte("iso5iso6mp41")), box("moov", mvhd, trak, mvex)...)
}

// fragment packs samples, the first decoded at start, into a moof+mdat pair.
func fragment(seq uint32, start int64, samples []sample) []byte {
	build := func(offset uint32) []byte {
		trun := u32(0x01000f01, uint32(len(samples)), offset)
		for _, s := range samples {
			flags := uint32(0x01010000) // depends on others, not a sync sample
			if s.key {
				flags = 0x02000000
			}
			trun = append(trun, u32(s.duration, uint32(len(s.data)), flags, uint32(s.offset))...)
		}
		return box("moof", box("mfhd", u32(0, seq)), box("traf",
			box("tfhd", u32(0x020000, videoTrackID)), // default-base-is-moof
			box("tfdt", u32(0x01000000), binary.BigEndian.AppendUint64(nil, uint64(start))),
			box("trun", trun)))
	}
	payload := make([][]byte, len(samples))
	for i, s := range samples {
		payload[i] = s.data
	}
	return append(build(uint32(len(build(0))+8)), box("mdat", payload...)...)
}

func parseVideoConfig(avcC []byte) (*videoConfig, error) {
	if len(avcC) < 8 || avcC[5]&0x1f == 0 {
		return nil, errors.New("H.264 配置损坏")
	}
	size := int(binary.BigEndian.Uint16(avcC[6:]))
	if len(avcC) < 8+size {
		return nil, errors.New("H.264 配置损坏")
	}
	width, height, err := spsSize(avcC[8 : 8+size])
	if err != nil {
		return nil, err
	}
	return &videoConfig{avcC: bytes.Clone(avcC), width: width, height: height}, nil
}

// bitReader reads big-endian bit fields; reading past the end yields zeros.
type bitReader struct {
	data []byte
	pos  int
}

func (b *bitReader) bits(n int) uint {
	var v uint
	for range n {
		v <<= 1
		if i := b.pos >> 3; i < len(b.data) {
			v |= uint(b.data[i]>>(7-b.pos&7)) & 1
		}
		b.pos++
	}
	return v
}

// ue reads an unsigned Exp-Golomb value.
func (b *bitReader) ue() uint {
	zeros := 0
	for b.bits(1) == 0 {
		if zeros++; zeros > 31 {
			return 0
		}
	}
	return 1<<zeros - 1 + b.bits(zeros)
}

func (b *bitReader) se() int {
	v := b.ue()
	if v&1 == 1 {
		return int(v+1) / 2
	}
	return -int(v / 2)
}

// spsSize reads the picture size out of an H.264 sequence parameter set.
func spsSize(nal []byte) (width, height int, err error) {
	rbsp := bytes.ReplaceAll(nal, []byte{0, 0, 3}, []byte{0, 0})
	b := &bitReader{data: rbsp}
	b.bits(8)
	profile := b.bits(8)
	b.bits(16)
	b.ue()
	chroma := uint(1)
	switch profile {
	case 100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135:
		if chroma = b.ue(); chroma == 3 {
			b.bits(1)
		}
		b.ue()
		b.ue()
		b.bits(1)
		if b.bits(1) == 1 {
			lists := 8
			if chroma == 3 {
				lists = 12
			}
			for i := range lists {
				if b.bits(1) == 0 {
					continue
				}
				size := 16
				if i >= 6 {
					size = 64
				}
				last, next := 8, 8
				for range size {
					if next != 0 {
						next = (last + b.se() + 256) % 256
					}
					if next != 0 {
						last = next
					}
				}
			}
		}
	}
	b.ue()
	switch b.ue() {
	case 0:
		b.ue()
	case 1:
		b.bits(1)
		b.se()
		b.se()
		for range min(b.ue(), 255) {
			b.se()
		}
	}
	b.ue()
	b.bits(1)
	mbWidth := int(b.ue()) + 1
	mapHeight := int(b.ue()) + 1
	fieldFactor := 2 - int(b.bits(1))
	if fieldFactor == 2 {
		b.bits(1)
	}
	b.bits(1)
	width, height = mbWidth*16, mapHeight*16*fieldFactor
	if b.bits(1) == 1 {
		cropX, cropY := 1, fieldFactor
		if chroma == 1 || chroma == 2 {
			cropX = 2
		}
		if chroma == 1 {
			cropY *= 2
		}
		left, right, top, bottom := int(b.ue()), int(b.ue()), int(b.ue()), int(b.ue())
		width -= (left + right) * cropX
		height -= (top + bottom) * cropY
	}
	if width <= 0 || height <= 0 || width > 16384 || height > 16384 {
		return 0, 0, errors.New("H.264 画面尺寸无效")
	}
	return width, height, nil
}
