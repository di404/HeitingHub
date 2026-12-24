package server

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/di404/HeitingHub/internal/bili"
)

// danmuStagger spaces out danmaku logins, which the API throttles.
const danmuStagger = 250 * time.Millisecond

type roomsMessage struct {
	Type  string      `json:"type"`
	Rooms []roomEntry `json:"rooms"`
	Error string      `json:"error"`
}

type danmuMessage struct {
	Type string `json:"type"`
	Room uint64 `json:"room"`
	// Name is empty when watching as a guest, who only gets masked names.
	Name    string            `json:"name"`
	Text    string            `json:"text"`
	Color   string            `json:"color"`
	Emotes  map[string]string `json:"emotes"`
	Sticker string            `json:"sticker"`
}

// danmuRequest asks for one room's danmaku.
type danmuRequest struct {
	Room  uint64 `json:"room"`
	Login bool   `json:"login"`
}

type onlineMessage struct {
	Type  string `json:"type"`
	Room  uint64 `json:"room"`
	Count uint64 `json:"count"`
}

type superChatMessage struct {
	Type     string `json:"type"`
	Room     uint64 `json:"room"`
	ID       uint64 `json:"id"`
	Name     string `json:"name,omitempty"`
	Price    int    `json:"price"`
	Text     string `json:"text"`
	Color    string `json:"color,omitempty"`
	Duration int    `json:"duration"`
	EndTime  int64  `json:"endTime,omitempty"`
}

type superChatDeleteMessage struct {
	Type string   `json:"type"`
	Room uint64   `json:"room"`
	IDs  []uint64 `json:"ids"`
}

func makeSuperChatMessage(room uint64, sc *bili.SuperChat, member bool) superChatMessage {
	msg := superChatMessage{
		Type:     "sc",
		Room:     room,
		ID:       sc.ID,
		Price:    sc.Price,
		Text:     sc.Message,
		Color:    sc.Color,
		Duration: sc.Duration,
	}
	if sc.Name != "" && (member || !strings.HasSuffix(sc.Name, "***")) {
		msg.Name = sc.Name
	}
	if !sc.EndTime.IsZero() {
		msg.EndTime = sc.EndTime.UnixMilli()
	}
	return msg
}

// events pushes the room list and danmaku. The page answers with the rooms
// whose danmaku it wants.
func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	out := make(chan any, 256)
	go s.watchDanmu(ctx, cancel, conn, out)

	updated, stop := s.rooms.listen()
	defer stop()
	for {
		var message any
		select {
		case <-ctx.Done():
			return
		case <-updated:
			entries, problem, ready := s.rooms.snapshot()
			if !ready {
				continue
			}
			message = roomsMessage{"rooms", entries, problem}
		case message = <-out:
		}
		writeCtx, done := context.WithTimeout(ctx, sendTimeout)
		err := wsjson.Write(writeCtx, conn, message)
		done()
		if err != nil {
			return
		}
	}
}

// watchDanmu keeps one danmaku session per requested room.
func (s *Server) watchDanmu(ctx context.Context, cancel context.CancelFunc, conn *websocket.Conn, out chan<- any) {
	defer cancel()
	sessions := map[danmuRequest]context.CancelFunc{}
	for {
		var wanted []danmuRequest
		if err := wsjson.Read(ctx, conn, &wanted); err != nil {
			return
		}
		keep := map[danmuRequest]bool{}
		opened := 0
		for _, request := range wanted {
			keep[request] = true
			if sessions[request] != nil {
				continue
			}
			roomCtx, stop := context.WithCancel(ctx)
			sessions[request] = stop
			go s.relayDanmu(roomCtx, request, time.Duration(opened)*danmuStagger, out)
			opened++
		}
		for request, stop := range sessions {
			if !keep[request] {
				stop()
				delete(sessions, request)
			}
		}
	}
}

func (s *Server) relayDanmu(ctx context.Context, request danmuRequest, delay time.Duration, out chan<- any) {
	select {
	case <-time.After(delay):
	case <-ctx.Done():
		return
	}
	id, client := request.Room, s.identities.client(request.Login)
	go s.fetchSuperChats(ctx, id, client, out)
	session := client.OpenSession(id)
	defer session.Close()
	for {
		var event any
		var open bool
		select {
		case <-ctx.Done():
			return
		case event, open = <-session.Events():
			if !open {
				return
			}
		}
		var message any
		switch e := event.(type) {
		case bili.EventDanmu:
			d := e.Danmu
			line := danmuMessage{Type: "danmu", Room: id, Text: d.Content, Color: d.ContentColor, Emotes: d.Emotes, Sticker: d.Sticker}
			if client.Member() {
				line.Name = d.Name
			}
			message = line
		case bili.EventSuperChat:
			message = makeSuperChatMessage(id, e.SuperChat, client.Member())
		case bili.EventSuperChatDelete:
			message = superChatDeleteMessage{Type: "sc_delete", Room: id, IDs: e.IDs}
		case bili.EventOnline:
			message = onlineMessage{"online", id, e.Count}
		case bili.EventLive, bili.EventPreparing, bili.EventTitle:
			s.rooms.poke()
			continue
		case bili.EventDisconnected:
			slog.Warn("danmaku disconnected", "room", id, "err", e.Err)
			continue
		default:
			continue
		}
		select {
		case out <- message:
		case <-ctx.Done():
			return
		}
	}
}

func (s *Server) fetchSuperChats(ctx context.Context, room uint64, client *bili.Client, out chan<- any) {
	list, err := client.GetSuperChats(ctx, room)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("fetch superchats", "room", room, "err", err)
		}
		return
	}
	now := time.Now()
	for _, sc := range list {
		if !sc.EndTime.IsZero() && !sc.EndTime.After(now) {
			continue
		}
		select {
		case out <- makeSuperChatMessage(room, sc, client.Member()):
		case <-ctx.Done():
			return
		}
	}
}
