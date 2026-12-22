package stream

import "bytes"

const (
	// fragmentSpan is how much media, in milliseconds, is sent at a time.
	fragmentSpan = 400
	// A timestamp step outside these bounds means the stream's clock restarted.
	jumpBack    = -500
	jumpForward = 3000
	// audioSlack absorbs FLV's millisecond rounding of audio timestamps.
	audioSlack = 60
)

// Sink receives a stream. Times are seconds on a timeline both kinds of media
// share. An init call comes before the media it describes, and again whenever
// the format changes.
type Sink interface {
	VideoInit(mime string, segment []byte) error
	VideoFragment(data []byte) error
	AudioInit(format *AudioFormat) error
	// AudioFrames passes AAC frames that follow each other without a gap.
	AudioFrames(start float64, frames [][]byte) error
}

// remuxer splits FLV tags into its sink's two kinds of media, on a timeline
// that carries on across reconnects of the source.
type remuxer struct {
	sink      Sink
	audioOnly bool

	// shift maps source timestamps onto the output timeline.
	shift    int64
	lastTime int64
	end      int64 // output time of the newest frame, milliseconds
	resync   bool

	video   *videoConfig
	needKey bool
	seq     uint32
	samples []sample
	times   []int64 // decode times of samples, milliseconds

	audio      *AudioFormat
	frames     [][]byte
	framesFrom int64 // audio samples
	nextAudio  int64 // audio samples
}

func newRemuxer(sink Sink, audioOnly bool) *remuxer {
	return &remuxer{sink: sink, audioOnly: audioOnly, resync: true, needKey: true}
}

// restart prepares for tags from a new connection.
func (m *remuxer) restart() { m.resync, m.needKey = true, true }

func (m *remuxer) tag(t flvTag) error {
	switch t.kind {
	case flvTagVideo:
		if m.audioOnly || len(t.data) < 5 || t.data[0]&0x80 != 0 || t.data[0]&0x0f != flvVideoAVC {
			return nil
		}
		switch t.data[1] {
		case 0:
			return m.setVideo(t.data[5:])
		case 1:
			offset := int32(uint32(t.data[2])<<24|uint32(t.data[3])<<16|uint32(t.data[4])<<8) >> 8
			return m.videoFrame(t.time, offset, t.data[0]>>4 == 1, t.data[5:])
		}
	case flvTagAudio:
		if len(t.data) < 3 || t.data[0]>>4 != flvSoundAAC {
			return nil
		}
		if t.data[1] == 0 {
			return m.setAudio(t.data[2:])
		}
		return m.audioFrame(t.time, t.data[2:])
	}
	return nil
}

func (m *remuxer) setVideo(avcC []byte) error {
	if m.video != nil && bytes.Equal(m.video.avcC, avcC) {
		return nil
	}
	config, err := parseVideoConfig(avcC)
	if err != nil {
		return err
	}
	if err := m.flushVideo(true); err != nil {
		return err
	}
	m.video, m.needKey = config, true
	return m.sink.VideoInit(`video/mp4; codecs="`+config.codec()+`"`, initSegment(config))
}

func (m *remuxer) setAudio(asc []byte) error {
	if m.audio != nil && bytes.Equal(m.audio.Config, asc) {
		return nil
	}
	format, err := parseAudioConfig(asc)
	if err != nil {
		return err
	}
	if err := m.flushAudio(); err != nil {
		return err
	}
	m.audio = format
	m.nextAudio = m.end * int64(format.Rate) / 1000
	return m.sink.AudioInit(format)
}

// place maps a source timestamp onto the output timeline.
func (m *remuxer) place(time int64) int64 {
	if step := time - m.lastTime; m.resync || step < jumpBack || step > jumpForward {
		m.shift = m.end - time
		m.resync = false
	}
	m.lastTime = time
	out := max(time+m.shift, 0)
	m.end = max(m.end, out)
	return out
}

func (m *remuxer) videoFrame(time int64, offset int32, key bool, data []byte) error {
	if m.video == nil || len(data) == 0 || (m.needKey && !key) {
		return nil
	}
	m.needKey = false
	at := m.place(time)
	if n := len(m.samples); n > 0 {
		at = max(at, m.times[n-1]+1)
		m.samples[n-1].duration = uint32(at - m.times[n-1])
		if at-m.times[0] >= fragmentSpan || key {
			if err := m.flushVideo(false); err != nil {
				return err
			}
		}
	}
	m.samples = append(m.samples, sample{data: data, offset: offset, key: key})
	m.times = append(m.times, at)
	return nil
}

// flushVideo sends the queued pictures. final means no picture follows that
// would tell how long the newest one lasts, so it gets a typical duration.
func (m *remuxer) flushVideo(final bool) error {
	if len(m.samples) == 0 {
		return nil
	}
	if last := &m.samples[len(m.samples)-1]; final && last.duration == 0 {
		last.duration = 33
	}
	m.seq++
	data := fragment(m.seq, m.times[0], m.samples)
	m.samples, m.times = nil, nil
	return m.sink.VideoFragment(data)
}

func (m *remuxer) audioFrame(time int64, data []byte) error {
	if m.audio == nil || len(data) == 0 {
		return nil
	}
	rate := int64(m.audio.Rate)
	at := m.place(time) * rate / 1000
	slack := audioSlack * rate / 1000
	switch drift := at - m.nextAudio; {
	case drift < -slack:
		return nil // overlaps what was already sent
	case drift > slack:
		if err := m.flushAudio(); err != nil {
			return err
		}
	default:
		at = m.nextAudio
	}
	if len(m.frames) == 0 {
		m.framesFrom = at
	}
	m.frames = append(m.frames, data)
	m.nextAudio = at + aacFrame
	if (m.nextAudio-m.framesFrom)*1000/rate >= fragmentSpan {
		return m.flushAudio()
	}
	return nil
}

func (m *remuxer) flushAudio() error {
	if len(m.frames) == 0 {
		return nil
	}
	frames := m.frames
	m.frames = nil
	return m.sink.AudioFrames(float64(m.framesFrom)/float64(m.audio.Rate), frames)
}
