package stream

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"testing"
)

type recorder struct {
	mimes  []string
	video  bytes.Buffer
	format *AudioFormat
	adts   bytes.Buffer
	audio  float64 // where the sound received so far ends
	gaps   int
}

func (r *recorder) VideoInit(mime string, segment []byte) error {
	r.mimes = append(r.mimes, mime)
	r.video.Write(segment)
	return nil
}

func (r *recorder) VideoFragment(data []byte) error {
	r.video.Write(data)
	return nil
}

func (r *recorder) AudioInit(format *AudioFormat) error {
	r.format = format
	return nil
}

func (r *recorder) AudioFrames(start float64, frames [][]byte) error {
	if math.Abs(start-r.audio) > 0.001 {
		r.gaps++
	}
	for _, frame := range frames {
		size := len(frame) + 7
		// ADTS: AAC-LC, 44.1 kHz, mono.
		r.adts.Write([]byte{0xff, 0xf1, 0x50, 0x40 | byte(size>>11), byte(size >> 3), byte(size<<5) | 0x1f, 0xfc})
		r.adts.Write(frame)
	}
	r.audio = start + float64(len(frames)*aacFrame)/float64(r.format.Rate)
	return nil
}

func testFLV(t *testing.T) []byte {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("needs ffmpeg")
	}
	cmd := exec.Command("ffmpeg", "-v", "error",
		"-f", "lavfi", "-i", "testsrc=size=642x362:rate=30:duration=6",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "60", "-bf", "2", "-c:a", "aac", "-ac", "1", "-f", "flv", "-")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func feed(t *testing.T, mux *remuxer, flv []byte) {
	t.Helper()
	reader, err := newFLVReader(bytes.NewReader(flv))
	if err != nil {
		t.Fatal(err)
	}
	mux.restart()
	for {
		tag, err := reader.next()
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := mux.tag(tag); err != nil {
			t.Fatal(err)
		}
	}
}

type probed struct {
	Streams []struct {
		Type     string `json:"codec_type"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
		Duration string `json:"duration"`
		Frames   string `json:"nb_read_frames"`
	} `json:"streams"`
}

func probe(t *testing.T, mp4 []byte) probed {
	t.Helper()
	// Decoding everything reports damaged samples on stderr.
	cmd := exec.Command("ffprobe", "-v", "warning", "-count_frames", "-show_streams", "-of", "json", "-")
	cmd.Stdin = bytes.NewReader(mp4)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil || stderr.Len() > 0 {
		t.Fatalf("ffprobe: %v\n%s", err, stderr.String())
	}
	var result probed
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestRemuxStaysContinuousAcrossReconnect(t *testing.T) {
	flv := testFLV(t)
	rec := new(recorder)
	mux := newRemuxer(rec, false)
	feed(t, mux, flv)
	feed(t, mux, flv)
	if err := errors.Join(mux.flushVideo(true), mux.flushAudio()); err != nil {
		t.Fatal(err)
	}
	if len(rec.mimes) != 1 || !strings.HasPrefix(rec.mimes[0], `video/mp4; codecs="avc1.`) {
		t.Fatalf("mimes %q", rec.mimes)
	}
	if rec.format.Codec != "mp4a.40.2" || rec.format.Rate != 44100 || rec.format.Channels != 1 {
		t.Fatalf("audio %+v", rec.format)
	}
	video := probe(t, rec.video.Bytes()).Streams[0]
	if video.Width != 642 || video.Height != 362 || video.Frames != "360" {
		t.Errorf("video %+v", video)
	}
	if end := videoEnd(t, rec.video.Bytes()); math.Abs(end-12) > 0.3 {
		t.Errorf("video ends at %.2fs, want 12s", end)
	}
	if math.Abs(rec.audio-12) > 0.3 {
		t.Errorf("audio ends at %.2fs, want 12s", rec.audio)
	}
	if rec.gaps > 1 {
		t.Errorf("%d gaps in the audio", rec.gaps)
	}
}

// videoEnd returns where the last fragment ends, failing on any hole or
// overlap between consecutive fragments.
func videoEnd(t *testing.T, mp4 []byte) float64 {
	t.Helper()
	var next uint64
	walk(mp4, func(kind string, body []byte) {
		switch kind {
		case "tfdt":
			if at := binary.BigEndian.Uint64(body[4:]); at != next {
				t.Errorf("fragment starts at %d, want %d", at, next)
			}
		case "trun":
			for i := range binary.BigEndian.Uint32(body[4:]) {
				next += uint64(binary.BigEndian.Uint32(body[12+16*i:]))
			}
		}
	})
	return float64(next) / videoTimescale
}

func walk(data []byte, visit func(string, []byte)) {
	for len(data) >= 8 {
		size := binary.BigEndian.Uint32(data)
		kind, body := string(data[4:8]), data[8:size]
		visit(kind, body)
		if kind == "moof" || kind == "traf" {
			walk(body, visit)
		}
		data = data[size:]
	}
}

func TestRemuxAudioOnly(t *testing.T) {
	rec := new(recorder)
	mux := newRemuxer(rec, true)
	feed(t, mux, testFLV(t))
	if err := mux.flushAudio(); err != nil {
		t.Fatal(err)
	}
	if rec.video.Len() > 0 {
		t.Error("got video")
	}
	audio := probe(t, rec.adts.Bytes()).Streams[0]
	if n, _ := strconv.Atoi(audio.Frames); audio.Type != "audio" || n < 255 {
		t.Errorf("got %+v", audio)
	}
}

func TestReadsAudioFromFMP4(t *testing.T) {
	cmd := exec.Command("ffmpeg", "-v", "error", "-i", "-", "-c", "copy",
		"-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "-")
	cmd.Stdin = bytes.NewReader(testFLV(t))
	mp4, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	track, err := parseInit(mp4)
	if err != nil {
		t.Fatal(err)
	}
	format, err := parseAudioConfig(track.config)
	if err != nil {
		t.Fatal(err)
	}
	if mime, ok := initMIME(mp4, format); !ok || !strings.HasSuffix(mime, `,mp4a.40.2"`) {
		t.Errorf("mime %q", mime)
	}
	start, units, err := mp4Samples(mp4, track)
	if err != nil || start > 0.1 || len(units) < 255 {
		t.Errorf("start %v, %d units, %v", start, len(units), err)
	}
}
