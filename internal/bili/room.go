package bili

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
)

var roomPattern = regexp.MustCompile(`^(?:https?://live\.bilibili\.com/(?:blanc/|h5/)?)?([0-9]+)(?:[/?#].*)?$`)

// ParseRoomID accepts a room number or a live.bilibili.com link.
func ParseRoomID(input string) (uint64, bool) {
	match := roomPattern.FindStringSubmatch(input)
	if match == nil {
		return 0, false
	}
	id, err := strconv.ParseUint(match[1], 10, 64)
	return id, err == nil && id != 0
}

// Room is a live room's public details.
type Room struct {
	RoomID     uint64 `json:"room_id"`
	ShortID    uint64 `json:"short_id"`
	Anchor     string `json:"uname"`
	Title      string `json:"title"`
	Area       string `json:"area_name"`
	Cover      string `json:"cover"`
	LiveStatus int    `json:"live_status"`
	LiveTime   string `json:"live_time"`
}

// IsLive reports whether the room is broadcasting. Status 2 is a replay loop.
func (r Room) IsLive() bool { return r.LiveStatus == 1 }

// roomBatch keeps the batch request's URL at a reasonable length.
const roomBatch = 50

// GetRooms looks up many rooms at once, keyed by their full room number.
func (c *Client) GetRooms(ctx context.Context, ids []uint64) (map[uint64]Room, error) {
	rooms := make(map[uint64]Room, len(ids))
	for batch := range slices.Chunk(ids, roomBatch) {
		query := url.Values{"req_biz": {"web_room_componet"}}
		for _, id := range batch {
			query.Add("room_ids", strconv.FormatUint(id, 10))
		}
		var data struct {
			Rooms json.RawMessage `json:"by_room_ids"`
		}
		if err := c.getJSON(ctx, "https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomBaseInfo?"+query.Encode(), &data); err != nil {
			return nil, err
		}
		// An empty result is encoded as [] instead of {}.
		if len(data.Rooms) == 0 || data.Rooms[0] != '{' {
			continue
		}
		var found map[string]Room
		if err := json.Unmarshal(data.Rooms, &found); err != nil {
			return nil, err
		}
		for _, room := range found {
			rooms[room.RoomID] = room
		}
	}
	return rooms, nil
}

type navData struct {
	IsLogin bool   `json:"isLogin"`
	Mid     uint64 `json:"mid"`
	WbiImg  struct {
		ImgURL string `json:"img_url"`
		SubURL string `json:"sub_url"`
	} `json:"wbi_img"`
}

// nav returns the account info. A guest (-101) still receives the WBI keys.
func (c *Client) nav(ctx context.Context) (*navData, int, error) {
	env, _, err := c.fetch(ctx, "https://api.bilibili.com/x/web-interface/nav")
	if err != nil {
		return nil, 0, err
	}
	if env.Code != 0 && env.Code != -101 {
		return nil, env.Code, env.err()
	}
	data := new(navData)
	if err := json.Unmarshal(env.Data, data); err != nil {
		return nil, env.Code, err
	}
	return data, env.Code, nil
}

// userID returns the logged-in account, or 0 for a guest. The answer is kept,
// because every room's danmaku connection asks for it.
func (c *Client) userID(ctx context.Context) (uint64, error) {
	c.user.Lock()
	defer c.user.Unlock()
	if c.user.known {
		return c.user.uid, nil
	}
	data, _, err := c.nav(ctx)
	if err != nil {
		return 0, err
	}
	if data.IsLogin {
		c.user.uid = data.Mid
	}
	c.user.known = true
	return c.user.uid, nil
}

// Member reports whether the client is known to be logged in. It is settled
// once a danmaku session has connected.
func (c *Client) Member() bool {
	c.user.Lock()
	defer c.user.Unlock()
	return c.user.uid != 0
}

// ensureBuvid obtains the device cookies the danmaku APIs now require.
func (c *Client) ensureBuvid(ctx context.Context) error {
	c.buvid.Lock()
	defer c.buvid.Unlock()
	if c.cookie("buvid3") != "" {
		return nil
	}
	var data struct {
		B3 string `json:"b_3"`
		B4 string `json:"b_4"`
	}
	if err := c.getJSON(ctx, "https://api.bilibili.com/x/frontend/finger/spi", &data); err != nil {
		return err
	}
	c.jar.SetCookies(cookieURL, []*http.Cookie{newCookie("buvid3", data.B3), newCookie("buvid4", data.B4)})
	return nil
}
