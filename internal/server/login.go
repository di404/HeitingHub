package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"

	"github.com/di404/HeitingHub/internal/bili"
	"github.com/di404/HeitingHub/internal/library"
)

// identities holds the two ways to watch a room: as a guest, which is the
// default, and with the saved login, for rooms the user turned it on for.
type identities struct {
	lib       *library.Library
	userAgent string
	guest     *bili.Client

	mu     sync.Mutex
	cookie string
	member *bili.Client
}

func newIdentities(lib *library.Library, userAgent string) *identities {
	return &identities{lib: lib, userAgent: userAgent, guest: bili.New(userAgent, "")}
}

// client returns the logged-in client if asked for, or the guest when there
// is no login. The login is read again every time, so one made in HeitingTUI
// counts at once.
func (i *identities) client(login bool) *bili.Client {
	if !login {
		return i.guest
	}
	cookie := i.lib.Cookie()
	if cookie == "" {
		return i.guest
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.member == nil || i.cookie != cookie {
		i.cookie, i.member = cookie, bili.New(i.userAgent, cookie)
	}
	return i.member
}

func replyJSON(w http.ResponseWriter, value any, err error) {
	if err != nil {
		reply(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(value)
}

// getLogin tells whether the saved login works.
func (s *Server) getLogin(w http.ResponseWriter, r *http.Request) {
	client := s.identities.client(true)
	if client == s.identities.guest {
		replyJSON(w, false, nil)
		return
	}
	valid, err := client.LoggedIn(r.Context())
	replyJSON(w, valid, err)
}

type loginCode struct {
	Key   string `json:"key"`
	Image []byte `json:"image"`
}

// startLogin makes a QR code to scan with the Bilibili app.
func (s *Server) startLogin(w http.ResponseWriter, r *http.Request) {
	image, key, err := s.identities.guest.GenerateQR(r.Context())
	replyJSON(w, loginCode{key, image}, err)
}

// pollLogin reports on a QR code and saves the login once it is confirmed.
func (s *Server) pollLogin(w http.ResponseWriter, r *http.Request) {
	// A client of its own keeps the new login's cookies away from the guest.
	status, cookies, err := bili.New(s.identities.userAgent, "").PollQR(r.Context(), r.PathValue("key"))
	if err == nil && status == bili.QRConfirmed {
		if cookies == "" {
			err = errors.New("登录没有返回账号信息，请重试")
		} else {
			err = s.lib.SaveCookie(cookies)
		}
	}
	names := map[bili.QRStatus]string{
		bili.QRConfirmed: "confirmed", bili.QRExpired: "expired", bili.QRScanned: "scanned",
	}
	replyJSON(w, names[status], err)
}
