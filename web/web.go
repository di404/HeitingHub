// Package web embeds the page.
package web

import "embed"

//go:embed *.html *.css *.js *.png *.webmanifest
var Files embed.FS
