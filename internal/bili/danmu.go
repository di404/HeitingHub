package bili

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

// Medal is the fan badge shown beside a name.
type Medal struct {
	Level     int
	ShipLevel int
	Name      string
	Color     string
}

// Danmu is one chat message. Empty colors mean the terminal default.
type Danmu struct {
	UID          uint64
	Name         string
	Time         time.Time
	Content      string
	Medal        *Medal
	NameColor    string
	ContentColor string
	// Emotes maps codes in Content, such as "[dog]", to image addresses.
	Emotes map[string]string
	// Sticker is the image sent in place of text, if any.
	Sticker string
}

// SuperChat is one paid highlighted message (SC).
type SuperChat struct {
	ID       uint64
	UID      uint64
	Name     string
	Price    int
	Message  string
	Color    string
	Duration int
	EndTime  time.Time
}

// parseDanmu reads the positional DANMU_MSG payload. Its layout is undocumented
// and varies, so a malformed message is skipped rather than crashing the app.
func parseDanmu(info []any) (danmu *Danmu) {
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("malformed danmaku", "err", r)
			danmu = nil
		}
	}()
	basic := info[0].([]any)
	user := info[2].([]any)
	rawMedal := info[3].([]any)

	var medal *Medal
	if len(rawMedal) > 10 {
		medal = &Medal{
			Level:     int(rawMedal[0].(float64)),
			Name:      rawMedal[1].(string),
			Color:     fmt.Sprintf("#%06X", int64(rawMedal[4].(float64))),
			ShipLevel: int(rawMedal[10].(float64)),
		}
	}
	contentColor := fmt.Sprintf("#%06X", int64(basic[3].(float64)))
	if strings.EqualFold(contentColor, "#FFFFFF") {
		contentColor = ""
	}
	return &Danmu{
		UID:          uint64(user[0].(float64)),
		Name:         user[1].(string),
		Time:         time.UnixMilli(int64(basic[4].(float64))),
		Content:      info[1].(string),
		Medal:        medal,
		NameColor:    user[7].(string),
		ContentColor: contentColor,
		Emotes:       parseEmotes(basic),
		Sticker:      parseSticker(basic),
	}
}

func parseEmotes(basic []any) map[string]string {
	if len(basic) <= 15 {
		return nil
	}
	details, _ := basic[15].(map[string]any)
	raw, _ := details["extra"].(string)
	var extra struct {
		Emotes map[string]struct {
			URL string `json:"url"`
		} `json:"emots"`
	}
	if json.Unmarshal([]byte(raw), &extra) != nil || len(extra.Emotes) == 0 {
		return nil
	}
	emotes := make(map[string]string, len(extra.Emotes))
	for code, emote := range extra.Emotes {
		emotes[code] = emote.URL
	}
	return emotes
}

func parseSticker(basic []any) string {
	if len(basic) <= 13 {
		return ""
	}
	sticker, _ := basic[13].(map[string]any)
	address, _ := sticker["url"].(string)
	return address
}

type rawSuperChat struct {
	ID                    uint64 `json:"id"`
	UID                   uint64 `json:"uid"`
	Price                 int    `json:"price"`
	Message               string `json:"message"`
	MessageTrans          string `json:"message_trans"`
	Time                  int    `json:"time"`
	EndTime               int64  `json:"end_time"`
	BackgroundBottomColor string `json:"background_bottom_color"`
	BackgroundPriceColor  string `json:"background_price_color"`
	UserInfo              struct {
		Uname string `json:"uname"`
	} `json:"user_info"`
	UInfo struct {
		Base struct {
			Name string `json:"name"`
		} `json:"base"`
	} `json:"uinfo"`
}

func (r rawSuperChat) toSuperChat() *SuperChat {
	text := strings.TrimSpace(r.Message)
	if text == "" {
		text = strings.TrimSpace(r.MessageTrans)
	}
	if text == "" {
		return nil
	}
	name := r.UserInfo.Uname
	if name == "" {
		name = r.UInfo.Base.Name
	}
	color := r.BackgroundBottomColor
	if color == "" {
		color = r.BackgroundPriceColor
	}
	var endTime time.Time
	if r.EndTime > 0 {
		endTime = time.Unix(r.EndTime, 0)
	}
	return &SuperChat{
		ID:       r.ID,
		UID:      r.UID,
		Name:     name,
		Price:    r.Price,
		Message:  text,
		Color:    color,
		Duration: r.Time,
		EndTime:  endTime,
	}
}

func parseSuperChat(raw json.RawMessage) *SuperChat {
	var data rawSuperChat
	if err := json.Unmarshal(raw, &data); err != nil {
		slog.Warn("malformed superchat", "err", err)
		return nil
	}
	return data.toSuperChat()
}

// GetSuperChats fetches currently active SuperChats for a room.
func (c *Client) GetSuperChats(ctx context.Context, roomID uint64) ([]*SuperChat, error) {
	if err := c.ensureBuvid(ctx); err != nil {
		return nil, err
	}
	var resp struct {
		List []rawSuperChat `json:"list"`
	}
	rawURL := fmt.Sprintf("https://api.live.bilibili.com/av/v1/SuperChat/getMessageList?room_id=%d", roomID)
	if err := c.getJSON(ctx, rawURL, &resp); err != nil {
		return nil, err
	}
	out := make([]*SuperChat, 0, len(resp.List))
	for _, item := range resp.List {
		if sc := item.toSuperChat(); sc != nil {
			out = append(out, sc)
		}
	}
	return out, nil
}
