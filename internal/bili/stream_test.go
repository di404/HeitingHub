package bili

import (
	"bytes"
	"encoding/json"
	"slices"
	"testing"

	"github.com/andybalholm/brotli"
)

func compress(t *testing.T, data []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	writer := brotli.NewWriter(&out)
	if _, err := writer.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestDecodeNestedBrotliFrames(t *testing.T) {
	first, second := []byte(`{"cmd":"LIVE"}`), []byte(`{"cmd":"PREPARING"}`)
	inner := append(packFrame(verPlain, opMessage, 0, first), packFrame(verPlain, opMessage, 0, second)...)
	outer := packFrame(verBrotli, opMessage, 0, compress(t, inner))

	parsed, err := readFrame(bytes.NewReader(outer))
	if err != nil {
		t.Fatal(err)
	}
	messages := decodeMessages(parsed)
	if len(messages) != 2 || !bytes.Equal(messages[0], first) || !bytes.Equal(messages[1], second) {
		t.Fatalf("got %q", messages)
	}
}

func TestReadFrameRejectsBadSizes(t *testing.T) {
	bad := packFrame(verPlain, opMessage, 0, nil)
	bad[3] = 4 // Total size smaller than the header.
	if _, err := readFrame(bytes.NewReader(bad)); err == nil {
		t.Fatal("expected an error")
	}
}

func TestParseCommandDanmu(t *testing.T) {
	info := []any{
		[]any{0, 1, 25, 16777215, 1700000000000},
		"你好",
		[]any{42, "名字", 0, 0, 0, 0, 0, "#00D1F1"},
		[]any{21, "牌子", "主播", 1, 398668, "", 0, 0, 0, 0, 3, 0},
	}
	body, err := json.Marshal(map[string]any{"cmd": "DANMU_MSG:4:0:2:2:2:0", "info": info})
	if err != nil {
		t.Fatal(err)
	}
	event, ok := parseCommand(body).(EventDanmu)
	if !ok {
		t.Fatalf("not a danmaku: %#v", parseCommand(body))
	}
	d := event.Danmu
	if d.Name != "名字" || d.Content != "你好" || d.ContentColor != "" || d.Medal.ShipLevel != 3 || d.Medal.Color != "#06154C" {
		t.Fatalf("got %+v medal %+v", d, d.Medal)
	}
}

func TestParseDanmuImages(t *testing.T) {
	basic := make([]any, 16)
	basic[3], basic[4] = 16777215.0, 1700000000000.0
	basic[13] = map[string]any{"url": "http://i0.hdslb.com/sticker.png"}
	basic[15] = map[string]any{"extra": `{"emots":{"[dog]":{"url":"http://i0.hdslb.com/dog.png"}}}`}
	user := []any{0.0, "名***", 0.0, 0.0, 0.0, 0.0, 0.0, ""}
	d := parseDanmu([]any{basic, "好[dog]", user, []any{}})
	if d == nil || d.Emotes["[dog]"] != "http://i0.hdslb.com/dog.png" || d.Sticker != "http://i0.hdslb.com/sticker.png" {
		t.Fatalf("got %+v", d)
	}
	basic[13], basic[15] = "{}", map[string]any{"extra": `{"emots":null}`}
	if d := parseDanmu([]any{basic, "好", user, []any{}}); d == nil || d.Emotes != nil || d.Sticker != "" {
		t.Fatalf("got %+v", d)
	}
}

func TestParseCommandMalformedDanmu(t *testing.T) {
	if event := parseCommand([]byte(`{"cmd":"DANMU_MSG","info":[1]}`)); event != nil {
		t.Fatalf("got %#v", event)
	}
}

func TestParseCommandSuperChat(t *testing.T) {
	raw := `{"cmd":"SUPER_CHAT_MESSAGE","data":{"id":21212241,"uid":456742374,"price":100,"background_bottom_color":"#E2B52B","time":98,"end_time":1798122187,"message":"点歌 远航星的告别","user_info":{"uname":"飞行雪绒小姐"}}}`
	event, ok := parseCommand([]byte(raw)).(EventSuperChat)
	if !ok {
		t.Fatalf("not a superchat: %#v", parseCommand([]byte(raw)))
	}
	sc := event.SuperChat
	if sc.ID != 21212241 || sc.Name != "飞行雪绒小姐" || sc.Price != 100 || sc.Message != "点歌 远航星的告别" || sc.Color != "#E2B52B" || sc.Duration != 98 || sc.EndTime.Unix() != 1798122187 {
		t.Fatalf("got %+v", sc)
	}

	del := `{"cmd":"SUPER_CHAT_MESSAGE_DELETE","data":{"ids":[21212241,99]}}`
	delEvent, ok := parseCommand([]byte(del)).(EventSuperChatDelete)
	if !ok || !slices.Equal(delEvent.IDs, []uint64{21212241, 99}) {
		t.Fatalf("got %#v", parseCommand([]byte(del)))
	}
}

func TestParseRoomID(t *testing.T) {
	cases := map[string]uint64{
		"7777":                                  7777,
		"https://live.bilibili.com/22222":       22222,
		"https://live.bilibili.com/blanc/1?a=b": 1,
		"https://live.bilibili.com/h5/3":        3,
		"abc":                                   0,
		"https://example.com/123":               0,
		"0":                                     0,
	}
	for input, want := range cases {
		got, ok := ParseRoomID(input)
		if got != want || ok != (want != 0) {
			t.Errorf("ParseRoomID(%q) = %d, %v", input, got, ok)
		}
	}
}

func TestWbiKnownVector(t *testing.T) {
	// From the bilibili-API-collect WBI documentation.
	mixin := mixinKey("7cd084941338484aae1ad9425b84077c", "4932caff0ff746eab6f01bf08b70ac45")
	if mixin != "ea1db124af3c7062474693fa704f4ff8" {
		t.Fatalf("got %s", mixin)
	}
}

func TestStreamURLsPreferNamedHosts(t *testing.T) {
	info := new(playInfo)
	raw := `{"live_status":1,"playurl_info":{"playurl":{"stream":[
	{"protocol_name":"http_hls","format":[{"format_name":"ts","codec":[{"base_url":"/hls","url_info":[{"host":"https://cn.example.com","extra":"?a"}]}]}]},
	{"protocol_name":"http_stream","format":[{"format_name":"flv","codec":[
		{"base_url":"/dead","is_pushing":false,"url_info":[{"host":"https://cn.example.com","extra":"?d"}]},
		{"base_url":"/live","url_info":[
			{"host":"https://1.2.3.4:486","extra":"?ip"},
			{"host":"https://x.mcdn.example.com","extra":"?m"},
			{"host":"https://cn.example.com","extra":"?c"}
		]}
	]}]}
	]}}}`
	if err := json.Unmarshal([]byte(raw), info); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"https://cn.example.com/live?c",
		"https://1.2.3.4:486/live?ip",
		"https://x.mcdn.example.com/live?m",
	}
	if got := info.streamURLs("http_stream", "flv"); !slices.Equal(got, want) {
		t.Fatalf("got %q", got)
	}
}
