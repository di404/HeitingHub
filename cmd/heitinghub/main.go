// HeitingHub plays every live room in the HeitingTUI list at once.
package main

import (
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/di404/HeitingHub/internal/library"
	"github.com/di404/HeitingHub/internal/server"
	"github.com/di404/HeitingHub/internal/window"
	"github.com/di404/HeitingHub/web"
)

const maxLogSize = 5 << 20

func main() {
	serve := flag.Bool("serve", false, "只启动服务并打印地址，不打开窗口")
	flag.Parse()

	if err := run(*serve); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if !*serve {
			window.ShowError(err.Error())
		}
		os.Exit(1)
	}
}

func run(serve bool) error {
	lib, err := library.Open()
	if err != nil {
		return err
	}
	if !serve {
		setupLog()
	}
	srv, err := server.Start(lib, web.Files)
	if err != nil {
		return err
	}
	if serve {
		fmt.Println(srv.URL())
		select {}
	}
	window.Run(srv.URL())
	return nil
}

func setupLog() {
	base, err := os.UserCacheDir()
	if err != nil {
		return
	}
	dir := filepath.Join(base, "heitinghub")
	if os.MkdirAll(dir, 0o700) != nil {
		return
	}
	path := filepath.Join(dir, "heitinghub.log")
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if info, err := os.Stat(path); err == nil && info.Size() > maxLogSize {
		flags |= os.O_TRUNC
	}
	if file, err := os.OpenFile(path, flags, 0o600); err == nil {
		slog.SetDefault(slog.New(slog.NewTextHandler(file, nil)))
	}
}
