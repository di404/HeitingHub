package server

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/di404/HeitingHub/internal/bili"
	"github.com/di404/HeitingHub/internal/library"
)

const (
	pollInterval = 30 * time.Second
	pokeGap      = 2 * time.Second
)

// roomEntry is a saved room as the page sees it.
type roomEntry struct {
	ID    uint64 `json:"id"`
	Name  string `json:"name"`
	Title string `json:"title"`
	Area  string `json:"area"`
	Cover string `json:"cover"`
	Live  bool   `json:"live"`
	// Since tells one broadcast of a room from the next.
	Since string `json:"since"`

	saved []uint64 // the numbers this room is saved under
}

// roomWatcher keeps the saved rooms' live status up to date.
type roomWatcher struct {
	lib    *library.Library
	client *bili.Client
	wake   chan struct{}

	mu        sync.Mutex
	entries   []roomEntry
	err       string
	loaded    bool
	listeners map[chan struct{}]struct{}
	// full maps short room numbers to full ones.
	full map[uint64]uint64
}

func newRoomWatcher(lib *library.Library, client *bili.Client) *roomWatcher {
	return &roomWatcher{
		lib: lib, client: client,
		wake:      make(chan struct{}, 1),
		listeners: map[chan struct{}]struct{}{},
		full:      map[uint64]uint64{},
	}
}

// poke asks for a refresh soon.
func (w *roomWatcher) poke() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *roomWatcher) run() {
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		entries, err := w.load(ctx)
		cancel()
		w.mu.Lock()
		if err != nil {
			slog.Warn("load rooms", "err", err)
			w.err = err.Error()
		} else {
			w.entries, w.err, w.loaded = entries, "", true
		}
		for listener := range w.listeners {
			notify(listener)
		}
		w.mu.Unlock()

		time.Sleep(pokeGap)
		select {
		case <-w.wake:
		case <-time.After(pollInterval):
		}
	}
}

func notify(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// load looks up every saved room, merging entries that lead to the same one.
func (w *roomWatcher) load(ctx context.Context) ([]roomEntry, error) {
	saved, err := w.lib.Rooms()
	if err != nil {
		return nil, err
	}
	ids := make([]uint64, len(saved))
	for i, room := range saved {
		ids[i] = room.ID
	}
	found, err := w.client.GetRooms(ctx, ids)
	if err != nil {
		return nil, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, room := range found {
		if room.ShortID != 0 {
			w.full[room.ShortID] = room.RoomID
		}
	}
	entries := make([]roomEntry, 0, len(saved))
	index := map[uint64]int{}
	for _, room := range saved {
		id := room.ID
		if full, ok := w.full[id]; ok {
			id = full
		}
		if i, ok := index[id]; ok {
			entries[i].saved = append(entries[i].saved, room.ID)
			continue
		}
		index[id] = len(entries)
		info := found[id]
		entry := roomEntry{
			ID: id, Name: info.Anchor, Title: info.Title, Area: info.Area, Cover: info.Cover,
			Live: info.IsLive(), Since: info.LiveTime, saved: []uint64{room.ID},
		}
		if entry.Name == "" {
			entry.Name = room.Name
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// snapshot returns the current list, and false before the first load.
func (w *roomWatcher) snapshot() ([]roomEntry, string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.entries, w.err, w.loaded || w.err != ""
}

func (w *roomWatcher) listen() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	ch <- struct{}{}
	w.mu.Lock()
	w.listeners[ch] = struct{}{}
	w.mu.Unlock()
	return ch, func() {
		w.mu.Lock()
		delete(w.listeners, ch)
		w.mu.Unlock()
	}
}

func (w *roomWatcher) add(ctx context.Context, id uint64) error {
	found, err := w.client.GetRooms(ctx, []uint64{id})
	if err != nil {
		return err
	}
	for _, room := range found {
		entries, _, _ := w.snapshot()
		for _, entry := range entries {
			if entry.ID == room.RoomID {
				return errors.New(entry.Name + "已经在列表里了")
			}
		}
		if err := w.lib.Add(library.Room{ID: room.RoomID, Name: room.Anchor}); err != nil {
			return err
		}
		w.poke()
		return nil
	}
	return errors.New("没有找到直播间 " + strconv.FormatUint(id, 10))
}

func (w *roomWatcher) remove(id uint64) error {
	entries, _, _ := w.snapshot()
	for _, entry := range entries {
		if entry.ID == id {
			if err := w.lib.Remove(entry.saved...); err != nil {
				return err
			}
			w.poke()
			return nil
		}
	}
	return errors.New("列表里没有这个直播间")
}
