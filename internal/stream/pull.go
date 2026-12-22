// Package stream pulls live streams and splits them into the forms a web view
// plays: fragmented MP4 for the picture and bare AAC frames for the sound.
package stream

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/di404/HeitingHub/internal/bili"
)

const (
	stallTimeout = 10 * time.Second
	maxBackoff   = 15 * time.Second
)

var errStalled = errors.New("直播流长时间没有数据")

// sinkError marks a failure of the receiving side, which no retry can fix.
type sinkError struct{ error }

func (e sinkError) Unwrap() error { return e.error }

// Puller downloads streams.
type Puller struct {
	UserAgent string
	Referer   string
	client    *http.Client
}

// NewPuller returns a Puller sending the given request headers.
func NewPuller(userAgent, referer string) *Puller {
	return &Puller{UserAgent: userAgent, Referer: referer, client: &http.Client{
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			TLSHandshakeTimeout:   5 * time.Second,
			ResponseHeaderTimeout: stallTimeout,
		},
	}}
}

// Play feeds sink until ctx ends, the sink fails or the room goes offline,
// moving to another address whenever the current one drops.
func (p *Puller) Play(ctx context.Context, resolve func(context.Context) (bili.Source, error), audioOnly bool, sink Sink) error {
	sink = sinkGuard{sink}
	mux := newRemuxer(sink, audioOnly)
	backoff := time.Second
	for {
		source, err := resolve(ctx)
		if errors.Is(err, bili.ErrOffline) {
			return err
		}
		if err == nil {
			for _, address := range source.URLs {
				began := time.Now()
				if source.Container == bili.HLS {
					err = p.playHLS(ctx, address, audioOnly, sink)
				} else {
					err = p.playFLV(ctx, address, mux)
				}
				var failed sinkError
				if ctx.Err() != nil || errors.As(err, &failed) {
					return err
				}
				slog.Warn("stream dropped", "err", err)
				if time.Since(began) > time.Minute {
					// It worked for a while, so its addresses may have expired.
					backoff = time.Second
					break
				}
			}
		} else {
			slog.Warn("resolve stream", "err", err)
		}
		select {
		case <-time.After(backoff):
		case <-ctx.Done():
			return ctx.Err()
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

// sinkGuard marks the errors that come from the sink.
type sinkGuard struct{ sink Sink }

func guard(err error) error {
	if err != nil {
		return sinkError{err}
	}
	return nil
}

func (g sinkGuard) VideoInit(mime string, segment []byte) error {
	return guard(g.sink.VideoInit(mime, segment))
}
func (g sinkGuard) VideoFragment(data []byte) error     { return guard(g.sink.VideoFragment(data)) }
func (g sinkGuard) AudioInit(format *AudioFormat) error { return guard(g.sink.AudioInit(format)) }
func (g sinkGuard) AudioFrames(start float64, frames [][]byte) error {
	return guard(g.sink.AudioFrames(start, frames))
}

func (p *Puller) playFLV(ctx context.Context, address string, mux *remuxer) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	resp, err := p.get(ctx, address)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	watchdog := time.AfterFunc(stallTimeout, func() { cancel(errStalled) })
	defer watchdog.Stop()
	failure := func(err error) error {
		if cause := context.Cause(ctx); cause != nil {
			return cause
		}
		return err
	}
	reader, err := newFLVReader(resp.Body)
	if err != nil {
		return failure(err)
	}
	mux.restart()
	for {
		tag, err := reader.next()
		if err != nil {
			return failure(err)
		}
		if err := mux.tag(tag); err != nil {
			return err
		}
		watchdog.Reset(stallTimeout)
	}
}
