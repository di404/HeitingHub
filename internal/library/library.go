// Package library reads the room list and login shared with HeitingTUI, and
// keeps HeitingHub's own mixer state.
package library

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/BurntSushi/toml"
)

// Room is a saved live room.
type Room struct {
	ID   uint64 `toml:"id"`
	Name string `toml:"name"`
}

// Library is the pair of directories holding everything on disk.
type Library struct {
	shared string // HeitingTUI's
	own    string

	mu sync.Mutex
}

// Open locates the files without requiring them to exist.
func Open() (*Library, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	return &Library{
		shared: envOr("HEITING_CONFIG_DIR", filepath.Join(base, "heiting")),
		own:    envOr("HEITINGHUB_CONFIG_DIR", filepath.Join(base, "heitinghub")),
	}, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func (l *Library) configPath() string { return filepath.Join(l.shared, "config.toml") }

// UserAgent returns the User-Agent set in HeitingTUI, or "" for the default.
func (l *Library) UserAgent() (string, error) {
	var cfg struct {
		UserAgent string `toml:"user_agent"`
	}
	err := l.decode(&cfg)
	return cfg.UserAgent, err
}

func (l *Library) cookiePath() string { return filepath.Join(l.shared, "cookie") }

// Cookie returns the shared login, or "" when there is none.
func (l *Library) Cookie() string {
	data, err := os.ReadFile(l.cookiePath())
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// SaveCookie stores a login, readable only by the current user.
func (l *Library) SaveCookie(cookie string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return writeFile(l.cookiePath(), []byte(cookie))
}

// Rooms returns the saved rooms. The file is read every time, so changes made
// in HeitingTUI show up.
func (l *Library) Rooms() ([]Room, error) {
	var cfg struct {
		Rooms []Room `toml:"rooms"`
	}
	err := l.decode(&cfg)
	return cfg.Rooms, err
}

func (l *Library) decode(out any) error {
	_, err := toml.DecodeFile(l.configPath(), out)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("读取配置文件 %s 失败: %w", l.configPath(), err)
	}
	return nil
}

// Add saves a room unless it is already in the list.
func (l *Library) Add(room Room) error {
	return l.editRooms(func(rooms []Room) []Room {
		for _, saved := range rooms {
			if saved.ID == room.ID {
				return rooms
			}
		}
		return append(rooms, room)
	})
}

// Remove deletes every entry whose saved number is in ids.
func (l *Library) Remove(ids ...uint64) error {
	return l.editRooms(func(rooms []Room) []Room {
		var kept []Room
	next:
		for _, saved := range rooms {
			for _, id := range ids {
				if saved.ID == id {
					continue next
				}
			}
			kept = append(kept, saved)
		}
		return kept
	})
}

// editRooms rewrites the room list and leaves HeitingTUI's settings alone,
// including ones this program does not know.
func (l *Library) editRooms(edit func([]Room) []Room) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	rooms, err := l.Rooms()
	if err != nil {
		return err
	}
	settings := map[string]any{}
	if err := l.decode(&settings); err != nil {
		return err
	}
	settings["rooms"] = edit(rooms)
	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(settings); err != nil {
		return err
	}
	return writeFile(l.configPath(), buf.Bytes())
}

// State returns the saved mixer state as JSON, or nil when there is none.
func (l *Library) State() []byte {
	data, err := os.ReadFile(filepath.Join(l.own, "state.json"))
	if err != nil {
		return nil
	}
	return data
}

// SaveState stores the mixer state.
func (l *Library) SaveState(data []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return writeFile(filepath.Join(l.own, "state.json"), data)
}

// Dir returns HeitingHub's own configuration directory.
func (l *Library) Dir() string { return l.own }

// ServerToken returns the persistent access token for serve mode, creating one
// on first use so browsers and PWAs stay signed in across restarts.
func (l *Library) ServerToken() (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	path := filepath.Join(l.own, "server-token")
	if data, err := os.ReadFile(path); err == nil {
		if token := strings.TrimSpace(string(data)); token != "" {
			return token, nil
		}
	}
	token := rand.Text()
	if err := writeFile(path, []byte(token+"\n")); err != nil {
		return "", err
	}
	return token, nil
}

func writeFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
