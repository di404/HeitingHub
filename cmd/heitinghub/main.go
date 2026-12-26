// HeitingHub plays every live room in the HeitingTUI list at once.
package main

import (
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strconv"

	"github.com/di404/HeitingHub/internal/library"
	"github.com/di404/HeitingHub/internal/server"
	"github.com/di404/HeitingHub/internal/window"
	"github.com/di404/HeitingHub/web"
)

const maxLogSize = 5 << 20

type serveConfig struct {
	enabled    bool
	listen     string
	tls        bool
	certFile   string
	keyFile    string
	setupAddr  string
	token      string
}

func main() {
	var cfg serveConfig
	flag.BoolVar(&cfg.enabled, "serve", false, "以服务端模式运行，供局域网设备通过浏览器访问")
	flag.StringVar(&cfg.listen, "listen", "", "服务端监听地址（启用 HTTPS 时默认 :8443，关闭时默认 :8080）")
	flag.BoolVar(&cfg.tls, "tls", true, "服务端模式启用 HTTPS（默认自动生成本地 CA 证书）")
	flag.StringVar(&cfg.certFile, "tls-cert", "", "自定义 TLS 证书文件路径")
	flag.StringVar(&cfg.keyFile, "tls-key", "", "自定义 TLS 私钥文件路径")
	flag.StringVar(&cfg.setupAddr, "setup-listen", "", "首次安装本地证书的 HTTP 引导地址（默认为主端口 +1，填 none 关闭）")
	flag.StringVar(&cfg.token, "token", "", "自定义访问口令（留空则自动生成并保存）")
	flag.Parse()

	if err := run(cfg); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if !cfg.enabled {
			window.ShowError(err.Error())
		}
		os.Exit(1)
	}
}

func run(cfg serveConfig) error {
	lib, err := library.Open()
	if err != nil {
		return err
	}
	if !cfg.enabled {
		setupLog()
		srv, err := server.Start(lib, web.Files)
		if err != nil {
			return err
		}
		window.Run(srv.URL())
		return nil
	}

	addr := cfg.listen
	if addr == "" {
		if cfg.tls {
			addr = ":8443"
		} else {
			addr = ":8080"
		}
	}
	setupAddr := cfg.setupAddr
	if setupAddr == "none" {
		setupAddr = ""
	} else if setupAddr == "" && cfg.tls && cfg.certFile == "" && cfg.keyFile == "" {
		setupAddr = nextPortAddr(addr)
	}
	token := cfg.token
	if token == "" {
		token, err = lib.ServerToken()
		if err != nil {
			return err
		}
	}

	srv, err := server.StartWithOptions(lib, web.Files, server.Options{
		Addr:      addr,
		Token:     token,
		Remote:    true,
		TLS:       cfg.tls,
		CertFile:  cfg.certFile,
		KeyFile:   cfg.keyFile,
		SetupAddr: setupAddr,
	})
	if err != nil {
		return err
	}
	printServeInfo(srv, cfg.tls)
	select {}
}

func nextPortAddr(addr string) string {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return ""
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port >= 65535 {
		return ""
	}
	return net.JoinHostPort(host, strconv.Itoa(port+1))
}

func printServeInfo(srv *server.Server, tlsEnabled bool) {
	scheme := "http"
	if tlsEnabled {
		scheme = "https"
	}
	port := strconv.Itoa(srv.Port())
	ips := server.LANIPs()

	fmt.Println("黑听 Hub 服务端已启动")
	if len(ips) > 0 {
		fmt.Println()
		fmt.Println("iPad / 局域网访问地址（首次打开可直接自动登录）：")
		for _, ip := range ips {
			fmt.Printf("  %s://%s/?token=%s\n", scheme, net.JoinHostPort(ip.String(), port), srv.Token())
		}
	}
	fmt.Printf("\n本机访问地址：\n  %s://%s/?token=%s\n", scheme, net.JoinHostPort("127.0.0.1", port), srv.Token())
	fmt.Printf("\n访问口令：%s\n", srv.Token())

	if setupPort := srv.SetupPort(); setupPort > 0 {
		sp := strconv.Itoa(setupPort)
		fmt.Println("\n首次在 iPad 使用请先打开下方地址安装并信任本地证书（只需一次）：")
		if len(ips) > 0 {
			for _, ip := range ips {
				fmt.Printf("  http://%s/\n", net.JoinHostPort(ip.String(), sp))
			}
		} else {
			fmt.Printf("  http://%s/\n", net.JoinHostPort("127.0.0.1", sp))
		}
	}
	fmt.Println("\n按 Ctrl+C 停止服务。")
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
