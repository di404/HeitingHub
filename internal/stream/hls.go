package stream

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// hlsLiveEdge is how many segments behind the newest one playback starts:
	// the newest segment may still be filling on other nodes.
	hlsLiveEdge    = 3
	maxHLSFetch    = 32 << 20
	minPlaylistGap = 500 * time.Millisecond
)

type hlsSegment struct {
	seq  uint64
	uri  string
	init string
}

type hlsPlaylist struct {
	target   time.Duration
	segments []hlsSegment
	variant  string
	ended    bool
}

func parsePlaylist(body []byte, base *url.URL) (*hlsPlaylist, error) {
	if !bytes.HasPrefix(bytes.TrimLeft(body, "\ufeff \r\n"), []byte("#EXTM3U")) {
		return nil, errors.New("不是 HLS 播放列表")
	}
	pl := &hlsPlaylist{target: time.Second}
	var seq uint64
	var init string
	variant := false
	scanner := bufio.NewScanner(bytes.NewReader(body))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		tag, value, _ := strings.Cut(line, ":")
		switch {
		case line == "":
		case tag == "#EXT-X-MEDIA-SEQUENCE":
			seq, _ = strconv.ParseUint(value, 10, 64)
		case tag == "#EXT-X-TARGETDURATION":
			if s, err := strconv.ParseFloat(value, 64); err == nil && s > 0 {
				pl.target = time.Duration(s * float64(time.Second))
			}
		case tag == "#EXT-X-MAP":
			if uri := attribute(value, "URI"); uri != "" {
				init = resolve(base, uri)
			}
		case tag == "#EXT-X-STREAM-INF":
			variant = true
		case tag == "#EXT-X-ENDLIST":
			pl.ended = true
		case strings.HasPrefix(line, "#"):
		case variant:
			if pl.variant == "" {
				pl.variant = resolve(base, line)
			}
		default:
			pl.segments = append(pl.segments, hlsSegment{seq: seq, uri: resolve(base, line), init: init})
			seq++
		}
	}
	return pl, scanner.Err()
}

func attribute(list, name string) string {
	for _, part := range strings.Split(list, ",") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok && key == name {
			return strings.Trim(value, `"`)
		}
	}
	return ""
}

func resolve(base *url.URL, ref string) string {
	u, err := base.Parse(ref)
	if err != nil {
		return ref
	}
	return u.String()
}

// playHLS forwards the segments of a live fMP4 playlist until it fails.
func (p *Puller) playHLS(ctx context.Context, playlist string, audioOnly bool, sink Sink) error {
	var (
		track   *mp4Track
		started bool
		next    uint64
		init    string
		fresh   = time.Now()
	)
	for {
		fetched := time.Now()
		base, err := url.Parse(playlist)
		if err != nil {
			return err
		}
		body, err := p.fetch(ctx, playlist)
		if err != nil {
			return err
		}
		pl, err := parsePlaylist(body, base)
		if err != nil {
			return err
		}
		if pl.variant != "" && len(pl.segments) == 0 {
			if pl.variant == playlist {
				return errors.New("HLS 播放列表循环引用")
			}
			playlist = pl.variant
			continue
		}
		segments := pl.segments
		if !started && len(segments) > 0 {
			segments = segments[max(0, len(segments)-hlsLiveEdge):]
			next, started = segments[0].seq, true
		}
		for _, seg := range segments {
			if seg.seq < next {
				continue
			}
			if seg.init == "" {
				return errors.New("HLS 流不是 fMP4 格式")
			}
			if seg.init != init {
				head, err := p.fetch(ctx, seg.init)
				if err != nil {
					return err
				}
				if track, err = parseInit(head); err != nil {
					return err
				}
				format, err := parseAudioConfig(track.config)
				if err != nil {
					return err
				}
				if err := sink.AudioInit(format); err != nil {
					return err
				}
				if mime, ok := initMIME(head, format); ok && !audioOnly {
					if err := sink.VideoInit(mime, head); err != nil {
						return err
					}
				}
				init = seg.init
			}
			data, err := p.fetch(ctx, seg.uri)
			if err != nil {
				return err
			}
			start, units, err := mp4Samples(data, track)
			if err != nil {
				return err
			}
			if len(units) > 0 {
				if err := sink.AudioFrames(start, units); err != nil {
					return err
				}
			}
			if !audioOnly {
				if err := sink.VideoFragment(data); err != nil {
					return err
				}
			}
			next, fresh = seg.seq+1, time.Now()
		}
		if pl.ended {
			return errors.New("HLS 直播流已结束")
		}
		if time.Since(fresh) > stallTimeout {
			return errStalled
		}
		select {
		case <-time.After(max(pl.target/2, minPlaylistGap) - time.Since(fetched)):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (p *Puller) fetch(ctx context.Context, rawURL string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, stallTimeout)
	defer cancel()
	resp, err := p.get(ctx, rawURL)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(io.LimitReader(resp.Body, maxHLSFetch))
}

func (p *Puller) get(ctx context.Context, rawURL string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", p.UserAgent)
	req.Header.Set("Referer", p.Referer)
	resp, err := p.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return resp, nil
}

// initMIME names the codecs of an fMP4 init segment that has H.264 video.
func initMIME(init []byte, audio *AudioFormat) (string, bool) {
	i := bytes.Index(init, []byte("avcC"))
	if i < 0 || len(init) < i+8 {
		return "", false
	}
	video := videoConfig{avcC: init[i+4:]}
	return `video/mp4; codecs="` + video.codec() + "," + audio.Codec + `"`, true
}
