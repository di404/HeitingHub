package bili

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/skip2/go-qrcode"
)

// QRStatus is the state of a login QR code.
type QRStatus int

const (
	QRConfirmed  QRStatus = 0
	QRExpired    QRStatus = 86038
	QRScanned    QRStatus = 86090
	QRNotScanned QRStatus = 86101
)

// GenerateQR requests a login code and returns it as a PNG, with the key that
// PollQR takes.
func (c *Client) GenerateQR(ctx context.Context) (png []byte, key string, err error) {
	var data struct {
		URL string `json:"url"`
		Key string `json:"qrcode_key"`
	}
	if err := c.getJSON(ctx, "https://passport.bilibili.com/x/passport-login/web/qrcode/generate", &data); err != nil {
		return nil, "", err
	}
	png, err = qrcode.Encode(data.URL, qrcode.Low, 440)
	return png, data.Key, err
}

// PollQR checks a login code. When it returns QRConfirmed, cookies holds the
// new login in "name=value; name=value" form.
func (c *Client) PollQR(ctx context.Context, key string) (status QRStatus, cookies string, err error) {
	env, resp, err := c.fetch(ctx,
		"https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key="+url.QueryEscape(key))
	if err != nil {
		return 0, "", err
	}
	if err := env.err(); err != nil {
		return 0, "", err
	}
	var data struct {
		Code QRStatus `json:"code"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil {
		return 0, "", err
	}
	if data.Code == QRConfirmed {
		var parts []string
		for _, cookie := range resp.Cookies() {
			parts = append(parts, cookie.Name+"="+cookie.Value)
		}
		cookies = strings.Join(parts, "; ")
	}
	return data.Code, cookies, nil
}

// LoggedIn asks Bilibili whether the client's login is still accepted.
func (c *Client) LoggedIn(ctx context.Context) (bool, error) {
	data, _, err := c.nav(ctx)
	if err != nil {
		return false, err
	}
	return data.IsLogin, nil
}
