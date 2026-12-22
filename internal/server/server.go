// Package server gives the web view its page, the room list, danmaku and
// streams over a loopback address.
package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os/exec"
	"strconv"
	"time"

	"github.com/coder/websocket"

	"github.com/di404/HeitingHub/internal/bili"
	"github.com/di404/HeitingHub/internal/library"
	"github.com/di404/HeitingHub/internal/stream"
)

const (
	tokenCookie  = "heitinghub"
	maxStateSize = 1 << 20
	// sendTimeout is how long the page may stop reading before it is dropped.
	sendTimeout = 30 * time.Second
	// maxResolving limits how many rooms look up their stream at once.
	maxResolving = 4
	// quality asks for the original stream. A guest gets the best one Bilibili
	// gives without a login.
	quality = 10000
)

// Server answers the web view.
type Server struct {
	lib        *library.Library
	identities *identities
	puller     *stream.Puller
	rooms      *roomWatcher
	token      string
	listener   net.Listener
	resolves   chan struct{}
}

// Start listens on a random loopback port.
func Start(lib *library.Library, page fs.FS) (*Server, error) {
	userAgent, err := lib.UserAgent()
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	identities := newIdentities(lib, userAgent)
	s := &Server{
		lib:        lib,
		identities: identities,
		puller:     stream.NewPuller(identities.guest.UserAgent(), bili.Referer),
		rooms:      newRoomWatcher(lib, identities.guest),
		token:      rand.Text(),
		listener:   listener,
		resolves:   make(chan struct{}, maxResolving),
	}
	go s.rooms.run()

	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(page))
	mux.HandleFunc("GET /api/state", s.getState)
	mux.HandleFunc("PUT /api/state", s.putState)
	mux.HandleFunc("POST /api/rooms", s.addRoom)
	mux.HandleFunc("DELETE /api/rooms/{id}", s.removeRoom)
	mux.HandleFunc("POST /api/rooms/{id}/open", s.openRoom)
	mux.HandleFunc("GET /api/login", s.getLogin)
	mux.HandleFunc("POST /api/login", s.startLogin)
	mux.HandleFunc("POST /api/login/{key}", s.pollLogin)
	mux.HandleFunc("GET /ws/events", s.events)
	mux.HandleFunc("GET /ws/stream", s.stream)
	go func() {
		if err := http.Serve(listener, s.authorize(mux)); err != nil {
			slog.Error("server stopped", "err", err)
		}
	}()
	return s, nil
}

// URL opens the page and carries the token that admits this window.
func (s *Server) URL() string {
	return "http://" + s.listener.Addr().String() + "/?token=" + s.token
}

// authorize keeps other local programs and web pages out: the server can edit
// the user's room list and acts with their login.
func (s *Server) authorize(next http.Handler) http.Handler {
	valid := func(token string) bool {
		return subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) == 1
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" && valid(r.URL.Query().Get("token")) {
			http.SetCookie(w, &http.Cookie{Name: tokenCookie, Value: s.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		cookie, err := r.Cookie(tokenCookie)
		if err != nil || !valid(cookie.Value) || r.Host != s.listener.Addr().String() {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) getState(w http.ResponseWriter, _ *http.Request) {
	state := s.lib.State()
	if !json.Valid(state) {
		state = []byte("{}")
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(state)
}

func (s *Server) putState(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStateSize))
	if err != nil || !json.Valid(body) {
		http.Error(w, "invalid state", http.StatusBadRequest)
		return
	}
	reply(w, s.lib.SaveState(body))
}

func (s *Server) addRoom(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	id, ok := bili.ParseRoomID(string(body))
	if !ok {
		reply(w, errors.New("请输入房间号或直播间链接"))
		return
	}
	reply(w, s.rooms.add(r.Context(), id))
}

func (s *Server) removeRoom(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseUint(r.PathValue("id"), 10, 64)
	if err == nil {
		err = s.rooms.remove(id)
	}
	reply(w, err)
}

func (s *Server) openRoom(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseUint(r.PathValue("id"), 10, 64)
	if err == nil {
		err = exec.Command("open", "https://live.bilibili.com/"+strconv.FormatUint(id, 10)).Run()
	}
	reply(w, err)
}

func reply(w http.ResponseWriter, err error) {
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// stream sends one room's media as binary messages. Text messages announce the
// format of what follows.
func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	room, err := strconv.ParseUint(query.Get("room"), 10, 64)
	if err != nil {
		http.Error(w, "invalid room", http.StatusBadRequest)
		return
	}
	audioOnly := query.Get("audio") == "1"
	client := s.identities.client(query.Get("login") == "1")

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx := conn.CloseRead(r.Context())
	resolve := func(ctx context.Context) (bili.Source, error) {
		select {
		case s.resolves <- struct{}{}:
			defer func() { <-s.resolves }()
		case <-ctx.Done():
			return bili.Source{}, ctx.Err()
		}
		return client.ResolveStream(ctx, room, quality, audioOnly)
	}
	err = s.puller.Play(ctx, resolve, audioOnly, socketSink{ctx, conn})
	if errors.Is(err, bili.ErrOffline) {
		s.rooms.poke()
		conn.Close(websocket.StatusNormalClosure, "offline")
	}
}

type socketSink struct {
	ctx  context.Context
	conn *websocket.Conn
}

func (s socketSink) write(kind websocket.MessageType, data []byte) error {
	ctx, cancel := context.WithTimeout(s.ctx, sendTimeout)
	defer cancel()
	return s.conn.Write(ctx, kind, data)
}

// The first byte of a binary message tells what it holds.
const (
	videoData = 1
	audioData = 2
)

func (s socketSink) announce(message map[string]any) error {
	data, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return s.write(websocket.MessageText, data)
}

func (s socketSink) VideoInit(mime string, segment []byte) error {
	if err := s.announce(map[string]any{"video": mime}); err != nil {
		return err
	}
	return s.VideoFragment(segment)
}

func (s socketSink) VideoFragment(data []byte) error {
	return s.write(websocket.MessageBinary, append([]byte{videoData}, data...))
}

func (s socketSink) AudioInit(format *stream.AudioFormat) error {
	return s.announce(map[string]any{"audio": format})
}

// AudioFrames sends the start time followed by length-prefixed frames.
func (s socketSink) AudioFrames(start float64, frames [][]byte) error {
	data := binary.BigEndian.AppendUint64([]byte{audioData}, math.Float64bits(start))
	for _, frame := range frames {
		data = binary.BigEndian.AppendUint32(data, uint32(len(frame)))
		data = append(data, frame...)
	}
	return s.write(websocket.MessageBinary, data)
}
