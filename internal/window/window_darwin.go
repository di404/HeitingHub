// Package window shows the page in a native macOS window.
package window

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=26.0
#cgo LDFLAGS: -framework Cocoa -framework WebKit -mmacosx-version-min=26.0
#include <stdlib.h>
void runWindow(const char *url);
void showError(const char *text);
*/
import "C"

import (
	"runtime"
	"unsafe"
)

func init() { runtime.LockOSThread() }

// Run shows url and returns only when the app quits. Call it from main.
func Run(url string) {
	raw := C.CString(url)
	defer C.free(unsafe.Pointer(raw))
	C.runWindow(raw)
}

// ShowError reports a failure to start.
func ShowError(text string) {
	raw := C.CString(text)
	defer C.free(unsafe.Pointer(raw))
	C.showError(raw)
}
