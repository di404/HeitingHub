// Package server gives the web view its page, the room list, danmaku and
// streams over a loopback address.
package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"html"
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

// Options configures how the server listens and authenticates clients.
type Options struct {
	Addr      string
	Token     string
	Remote    bool
	TLS       bool
	CertFile  string
	KeyFile   string
	SetupAddr string
}

// Server answers the web view or remote browsers.
type Server struct {
	lib           *library.Library
	identities    *identities
	puller        *stream.Puller
	rooms         *roomWatcher
	token         string
	remote        bool
	tlsEnabled    bool
	listener      net.Listener
	setupListener net.Listener
	resolves      chan struct{}
}

// Start listens on a random loopback port for the native desktop window.
func Start(lib *library.Library, page fs.FS) (*Server, error) {
	return StartWithOptions(lib, page, Options{Addr: "127.0.0.1:0"})
}

// StartWithOptions starts the server with the given options.
func StartWithOptions(lib *library.Library, page fs.FS, opts Options) (*Server, error) {
	userAgent, err := lib.UserAgent()
	if err != nil {
		return nil, err
	}
	addr := opts.Addr
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	rawListener, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}

	listener := rawListener
	var caDER []byte
	if opts.TLS {
		var tlsCfg *tls.Config
		if opts.CertFile != "" || opts.KeyFile != "" {
			cert, err := tls.LoadX509KeyPair(opts.CertFile, opts.KeyFile)
			if err != nil {
				rawListener.Close()
				return nil, fmt.Errorf("加载 TLS 证书失败: %w", err)
			}
			tlsCfg = &tls.Config{
				MinVersion:   tls.VersionTLS12,
				Certificates: []tls.Certificate{cert},
			}
		} else {
			local, err := prepareLocalTLS(lib.Dir(), LANIPs())
			if err != nil {
				rawListener.Close()
				return nil, fmt.Errorf("准备本地 HTTPS 证书失败: %w", err)
			}
			tlsCfg = local.config
			caDER = local.caDER
		}
		listener = tls.NewListener(rawListener, tlsCfg)
	}

	token := opts.Token
	if token == "" {
		token = rand.Text()
	}

	identities := newIdentities(lib, userAgent)
	s := &Server{
		lib:        lib,
		identities: identities,
		puller:     stream.NewPuller(identities.guest.UserAgent(), bili.Referer),
		rooms:      newRoomWatcher(lib, identities.guest),
		token:      token,
		remote:     opts.Remote,
		tlsEnabled: opts.TLS,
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

	if opts.Remote && opts.TLS && len(caDER) > 0 && opts.SetupAddr != "" {
		setupListener, err := net.Listen("tcp", opts.SetupAddr)
		if err != nil {
			slog.Warn("setup guide server failed to listen", "addr", opts.SetupAddr, "err", err)
		} else {
			s.setupListener = setupListener
			go s.serveCertSetup(setupListener, caDER)
		}
	}

	return s, nil
}

// URL opens the page and carries the token that admits this window.
func (s *Server) URL() string {
	scheme := "http"
	if s.tlsEnabled {
		scheme = "https"
	}
	return scheme + "://" + s.listener.Addr().String() + "/?token=" + s.token
}

// Token returns the access token required by this server.
func (s *Server) Token() string { return s.token }

// Port returns the main listening TCP port.
func (s *Server) Port() int {
	if addr, ok := s.listener.Addr().(*net.TCPAddr); ok {
		return addr.Port
	}
	return 0
}

// SetupPort returns the HTTP certificate setup port, or 0 if disabled.
func (s *Server) SetupPort() int {
	if s.setupListener == nil {
		return 0
	}
	if addr, ok := s.setupListener.Addr().(*net.TCPAddr); ok {
		return addr.Port
	}
	return 0
}

func (s *Server) setAuthCookie(w http.ResponseWriter) {
	cookie := &http.Cookie{
		Name:     tokenCookie,
		Value:    s.token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	}
	if s.remote {
		cookie.SameSite = http.SameSiteLaxMode
		cookie.Secure = s.tlsEnabled
		cookie.MaxAge = 30 * 24 * 3600
	}
	http.SetCookie(w, cookie)
}

func isPublicAsset(path string) bool {
	switch path {
	case "/manifest.webmanifest", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png":
		return true
	default:
		return false
	}
}

// authorize keeps other local programs and web pages out: the server can edit
// the user's room list and acts with their login.
func (s *Server) authorize(next http.Handler) http.Handler {
	valid := func(token string) bool {
		return subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) == 1
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" && valid(r.URL.Query().Get("token")) {
			s.setAuthCookie(w)
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		if s.remote {
			if r.Method == http.MethodPost && r.URL.Path == "/auth" {
				if valid(r.FormValue("token")) {
					s.setAuthCookie(w)
					http.Redirect(w, r, "/", http.StatusSeeOther)
					return
				}
				s.writeLoginPage(w, "口令不正确，请重试")
				return
			}
			if r.Method == http.MethodGet && isPublicAsset(r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}
		}
		cookie, err := r.Cookie(tokenCookie)
		hostOK := s.remote || r.Host == s.listener.Addr().String()
		if err != nil || !valid(cookie.Value) || !hostOK {
			if s.remote && r.Method == http.MethodGet && r.URL.Path == "/" {
				s.writeLoginPage(w, "")
				return
			}
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) writeLoginPage(w http.ResponseWriter, errMsg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	msg := ""
	if errMsg != "" {
		msg = `<p class="err">` + html.EscapeString(errMsg) + `</p>`
	}
	fmt.Fprintf(w, `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>黑听 Hub</title>
<style>
  :root { color-scheme: dark; font: 15px/1.5 system-ui, "PingFang SC", sans-serif; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #0e0e10; color: #ececee; padding: 24px; }
  form { width: min(340px, 100%%); padding: 24px; border-radius: 14px; background: #19191c; box-shadow: 0 0 0 1px #2e2e33; display: flex; flex-direction: column; gap: 14px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; }
  p { margin: 0; color: #98989f; font-size: 13px; }
  .err { color: #ff4f3f; }
  input { height: 42px; padding: 0 12px; border: 1px solid #2e2e33; border-radius: 8px; background: #0e0e10; color: #ececee; font: inherit; }
  button { height: 42px; border: 0; border-radius: 8px; background: #35d07f; color: #0c1710; font: 600 15px/1 system-ui; cursor: pointer; }
</style>
</head>
<body>
<form method="post" action="/auth">
  <h1>黑听 Hub</h1>
  <p>请输入终端里显示的访问口令。</p>
  %s
  <input name="token" type="password" placeholder="访问口令" autocomplete="current-password" required autofocus>
  <button type="submit">进入</button>
</form>
</body>
</html>`, msg)
}

func (s *Server) serveCertSetup(ln net.Listener, caDER []byte) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ca.crt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-x509-ca-cert")
		w.Header().Set("Content-Disposition", `attachment; filename="heitinghub-ca.crt"`)
		w.Header().Set("Cache-Control", "no-store")
		w.Write(caDER)
	})
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		target := fmt.Sprintf("https://%s/", net.JoinHostPort(host, strconv.Itoa(s.Port())))
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprintf(w, `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>安装黑听 Hub 本地证书</title>
<style>
  :root { color-scheme: dark; font: 15px/1.6 system-ui, "PingFang SC", sans-serif; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #0e0e10; color: #ececee; padding: 24px; }
  main { width: min(460px, 100%%); padding: 26px; border-radius: 16px; background: #19191c; box-shadow: 0 0 0 1px #2e2e33; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 18px; color: #98989f; font-size: 14px; }
  ol { margin: 0 0 22px; padding-left: 20px; display: flex; flex-direction: column; gap: 10px; }
  li strong { color: #ececee; }
  .actions { display: flex; flex-direction: column; gap: 10px; }
  a.btn { display: grid; place-items: center; height: 44px; border-radius: 10px; text-decoration: none; font-weight: 600; }
  a.primary { background: #35d07f; color: #0c1710; }
  a.secondary { background: #232327; color: #ececee; box-shadow: inset 0 0 0 1px #2e2e33; }
</style>
</head>
<body>
<main>
  <h1>首次使用：在 iPad 上信任本地证书</h1>
  <p>只需操作这一次，之后即可直接通过 HTTPS 打开黑听 Hub 并添加到主屏幕。</p>
  <ol>
    <li>点下方按钮下载证书，弹出提示时选择<strong>允许</strong>。</li>
    <li>打开 iPad <strong>设置</strong> → 顶部<strong>已下载描述文件</strong> → 点右上角<strong>安装</strong>。</li>
    <li>在<strong>设置 → 通用 → 关于本机 → 证书信任设置</strong>里，打开 <strong>HeitingHub Local CA</strong> 的开关。</li>
  </ol>
  <div class="actions">
    <a class="btn primary" href="/ca.crt">1. 下载本地证书</a>
    <a class="btn secondary" href="%s">2. 信任完成后打开黑听 Hub</a>
  </div>
</main>
</body>
</html>`, html.EscapeString(target))
	})
	if err := http.Serve(ln, mux); err != nil {
		slog.Error("setup guide server stopped", "err", err)
	}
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
