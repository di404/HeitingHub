package library

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func open(t *testing.T, config string) *Library {
	t.Helper()
	shared := t.TempDir()
	t.Setenv("HEITING_CONFIG_DIR", shared)
	t.Setenv("HEITINGHUB_CONFIG_DIR", t.TempDir())
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "cookie"), []byte("SESSDATA=x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	return lib
}

func TestEditingRoomsKeepsOtherSettings(t *testing.T) {
	lib := open(t, "volume = 80\nunknown = \"kept\"\n[[rooms]]\nid = 1\nname = \"一\"\n[[rooms]]\nid = 2\nname = \"二\"\n")
	if err := lib.Add(Room{ID: 3, Name: "三"}); err != nil {
		t.Fatal(err)
	}
	if err := lib.Add(Room{ID: 2, Name: "重复"}); err != nil {
		t.Fatal(err)
	}
	if err := lib.Remove(1); err != nil {
		t.Fatal(err)
	}
	rooms, err := lib.Rooms()
	if err != nil || !slices.Equal(rooms, []Room{{2, "二"}, {3, "三"}}) {
		t.Fatalf("got %v, %v", rooms, err)
	}
	data, _ := os.ReadFile(lib.configPath())
	if !strings.Contains(string(data), "volume = 80") || !strings.Contains(string(data), `unknown = "kept"`) {
		t.Fatalf("settings lost:\n%s", data)
	}
}

func TestBrokenConfigIsNotOverwritten(t *testing.T) {
	lib := open(t, "volume = = 1")
	if err := lib.Add(Room{ID: 3}); err == nil {
		t.Fatal("expected an error")
	}
	if data, _ := os.ReadFile(lib.configPath()); string(data) != "volume = = 1" {
		t.Fatalf("file changed: %s", data)
	}
}

func TestSaveCookie(t *testing.T) {
	lib := open(t, "")
	if got := lib.Cookie(); got != "SESSDATA=x" {
		t.Fatalf("got %q", got)
	}
	if err := lib.SaveCookie("SESSDATA=y"); err != nil {
		t.Fatal(err)
	}
	if got := lib.Cookie(); got != "SESSDATA=y" {
		t.Fatalf("got %q", got)
	}
	if info, err := os.Stat(lib.cookiePath()); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("got %v, %v", info, err)
	}
}
