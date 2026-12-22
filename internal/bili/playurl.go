package bili

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"sort"
	"strings"
)

var (
	// ErrOffline means the room is not broadcasting.
	ErrOffline = errors.New("直播间未开播")
	// ErrNoStream means the room is live but offers nothing playable.
	ErrNoStream = errors.New("没有可用的直播流")
)

// Container is how a stream is packaged.
type Container int

const (
	FLV Container = iota
	HLS
)

// Source is a playable stream: equivalent addresses, best first.
type Source struct {
	URLs      []string
	Container Container
}

type playInfo struct {
	LiveStatus  int `json:"live_status"`
	PlayurlInfo *struct {
		Playurl *struct {
			Stream []struct {
				ProtocolName string `json:"protocol_name"`
				Format       []struct {
					FormatName string `json:"format_name"`
					Codec      []struct {
						BaseURL   string `json:"base_url"`
						IsPushing *bool  `json:"is_pushing"`
						URLInfo   []struct {
							Host  string `json:"host"`
							Extra string `json:"extra"`
						} `json:"url_info"`
					} `json:"codec"`
				} `json:"format"`
			} `json:"stream"`
		} `json:"playurl"`
	} `json:"playurl_info"`
}

// streamURLs lists the addresses of one protocol and container, named CDN
// nodes first: bare IPs and peer-assisted "mcdn" hosts are less reliable.
func (p *playInfo) streamURLs(protocol, format string) []string {
	if p.PlayurlInfo == nil || p.PlayurlInfo.Playurl == nil {
		return nil
	}
	var urls []string
	for _, stream := range p.PlayurlInfo.Playurl.Stream {
		if stream.ProtocolName != protocol {
			continue
		}
		for _, f := range stream.Format {
			if f.FormatName != format {
				continue
			}
			for _, codec := range f.Codec {
				if codec.IsPushing != nil && !*codec.IsPushing {
					continue
				}
				for _, info := range codec.URLInfo {
					urls = append(urls, info.Host+codec.BaseURL+info.Extra)
				}
			}
		}
	}
	sort.SliceStable(urls, func(i, j int) bool {
		return !unreliableHost(urls[i]) && unreliableHost(urls[j])
	})
	return urls
}

func unreliableHost(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return true
	}
	return net.ParseIP(parsed.Hostname()) != nil || strings.Contains(parsed.Hostname(), "mcdn")
}

// ResolveStream finds a room's H.264 stream. quality is Bilibili's "qn"; the
// server picks the closest one the room offers. With audioOnly the FLV stream
// carries no video, although its URL and metadata look unchanged.
//
// Nearly every room offers FLV; a few, such as big game launches, only offer
// fMP4 HLS. Rooms without transcoding may only list their stream under ptype=1.
func (c *Client) ResolveStream(ctx context.Context, roomID uint64, quality int, audioOnly bool) (Source, error) {
	only := 0
	if audioOnly {
		only = 1
	}
	for _, ptype := range []int{8, 1} {
		info := new(playInfo)
		err := c.getJSON(ctx, fmt.Sprintf(
			"https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=%d&protocol=0,1&format=0,1,2&codec=0&qn=%d&platform=web&ptype=%d&only_audio=%d",
			roomID, quality, ptype, only), info)
		if err != nil {
			return Source{}, err
		}
		if info.LiveStatus != 1 {
			return Source{}, ErrOffline
		}
		if urls := info.streamURLs("http_stream", "flv"); len(urls) > 0 {
			return Source{URLs: urls, Container: FLV}, nil
		}
		if urls := info.streamURLs("http_hls", "fmp4"); len(urls) > 0 {
			return Source{URLs: urls, Container: HLS}, nil
		}
	}
	return Source{}, ErrNoStream
}
